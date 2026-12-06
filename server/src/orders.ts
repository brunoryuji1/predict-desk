// Envio de ordens com foco em latência e previsibilidade.
// - Preço limite vem do book ao vivo do navegador: não gastamos uma ida extra para "estimar preço".
// - Idempotência por clientId: clique duplo nunca vira ordem dupla.
// - Cada ordem retorna a medição de tempo de cada chamada HTTP envolvida.
import { AssetType, OrderSide, OrderType } from "@polymarket/client";
import { createMarketOrder, fetchBalanceAllowance } from "@polymarket/client/actions";
import { config } from "./config";
import { DeskError, describeError, getSecure, withTimings, type Timing } from "./poly";
import { findMarketByAsset } from "./markets";
import { refreshAccount } from "./account";
import { addLocalOrder, refreshOpenOrders } from "./openOrders";
import { log } from "./log";

export type OrderRequest = {
  clientId: string;
  assetId: string;
  side: "BUY" | "SELL";
  amount?: number; // USD (compra)
  shares?: number; // shares (venda / cashout)
  limitPrice: number; // pior preço aceitável (0–1); em LIMIT é o preço da ordem
  // FAK/FOK = a mercado com preço limite. LIMIT = ordem que fica no book (GTC, post-only: nunca cruza o spread).
  orderType?: "FAK" | "FOK" | "LIMIT";
};

export type OrderResult = {
  clientId: string;
  ok: boolean;
  orderId?: string;
  status?: string;
  filledShares?: number;
  spent?: number;
  avgPrice?: number;
  limitShares?: number; // ordem limite: shares colocadas no book
  limitPrice?: number;
  error?: string;
  code?: string;
  ms: number;
  timings: Timing[];
};

const inflight = new Map<string, Promise<OrderResult>>();
const recent = new Map<string, OrderResult>();

function roundToTick(p: number, tick: number, dir: "up" | "down") {
  const decimals = Math.max(0, Math.round(-Math.log10(tick)));
  const n = p / tick;
  const r = dir === "up" ? Math.ceil(n - 1e-9) : Math.floor(n + 1e-9);
  const v = Math.min(1 - tick, Math.max(tick, r * tick));
  return Number(v.toFixed(decimals));
}

const FRIENDLY: [RegExp, string][] = [
  [/balance|allowance/i, "Saldo ou aprovação insuficiente"],
  [/fok|fully filled|not filled|no match|insufficient liquidity/i, "Sem liquidez no preço limite (nada executado)"],
  [/closed|not accepting|inactive|resolved/i, "Mercado fechado para ordens"],
  [/tick/i, "Preço fora do tick do mercado"],
  [/post.?only|cross/i, "O preço já cruzou o spread (ordem limite não executa a mercado)"],
  [/rate.?limit|429/i, "Limite de requisições da Polymarket atingido; tente em instantes"],
  [/lower than the minimum|min(imum)? (size|amount)|too small/i, "Valor abaixo do mínimo do mercado"],
];
// ---------- Saldo real do token (antes de vender) ----------
// A lista de posições da data-api atualiza com atraso; o saldo do token na CLOB é o que a ordem vai checar.
const balCache = new Map<string, { sh: number; at: number }>();
/** Shares que a carteira tem de fato deste token (CLOB). Cache curto para o modal de cashout + envio. */
export async function tokenBalance(assetId: string, maxAgeMs = 4_000): Promise<number> {
  const hit = balCache.get(assetId);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.sh;
  const r = await fetchBalanceAllowance(getSecure(), { assetId, assetType: AssetType.CONDITIONAL_V2 });
  const sh = Number(r.balance) / 1e6;
  balCache.set(assetId, { sh, at: Date.now() });
  return sh;
}
const MIN_SELL = 0.01;
const floor2 = (x: number) => Math.floor(x * 100 + 1e-9) / 100;
const fSh = (x: number) => x.toLocaleString("pt-PT", { maximumFractionDigits: 4 });
function nothingToSell(held: number) {
  return new DeskError(
    "NOTHING_TO_SELL",
    held > 0
      ? `Nada a vender: essa posição já foi vendida (sobrou ${fSh(held)} share, pequeno demais para vender)`
      : "Nada a vender: essa posição já foi vendida",
    409,
  );
}

// ---------- ordens "delayed" (atraso de matching dos mercados de esporte) ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const DELAY_WAIT_MS = 12_000;
/**
 * Acompanha a ordem até sair de "delayed" (consulta a cada 250 ms) e devolve o executado de verdade.
 * making/taking no mesmo sentido da resposta da CLOB: venda = shares dadas / USD recebidos; compra = USD / shares.
 */
async function waitDelayed(orderId: string, r: OrderRequest, t0: number) {
  const c = getSecure();
  const since = Math.floor(Date.now() / 1000) - 30;
  const until = performance.now() + DELAY_WAIT_MS;
  let o: any = null;
  while (performance.now() < until) {
    await sleep(250);
    o = await c.fetchOrder({ orderId }).catch(() => null); // logo após o envio a CLOB pode ainda não achar a ordem
    if (o && !/^(delayed|live)$/i.test(String(o.status))) break;
  }
  if (!o) {
    log.warn(`ORDEM ${orderId.slice(0, 10)}… delayed sem resposta em ${DELAY_WAIT_MS / 1000}s`);
    return null;
  }
  const shares = Number(o.sizeMatched) || 0;
  // USD real pelos fills da ordem (preço de cada maker); sem eles, o preço limite como estimativa.
  let usd = 0, got = 0;
  if (shares > 0) {
    try {
      const page = await c.listAccountTrades({ after: String(since) }).firstPage();
      for (const t of page.items as any[]) {
        if (String(t.takerOrderId) !== orderId || /FAILED/i.test(String(t.status ?? ""))) continue;
        for (const m of t.makerOrders ?? []) {
          const amt = Number(m.matchedAmount) || 0;
          const p = String(m.assetId ?? m.tokenId) === r.assetId ? Number(m.price) : 1 - Number(m.price);
          got += amt;
          usd += amt * p;
        }
      }
    } catch (e) {
      log.warn(`fills da ordem delayed: ${describeError(e)}`);
    }
    if (got < shares - 1e-6) usd += (shares - got) * Number(o.price || r.limitPrice);
  }
  const status = `${String(o.status).toLowerCase()} (após atraso)`;
  log.info(`ORDEM delayed → ${o.status}: ${shares.toFixed(2)} sh, $${usd.toFixed(2)} em ${Math.round(performance.now() - t0)}ms`);
  return r.side === "SELL" ? { making: shares, taking: usd, status } : { making: usd, taking: shares, status };
}

function friendly(msg: string) {
  for (const [re, txt] of FRIENDLY) if (re.test(msg)) return `${txt} · ${msg}`;
  return msg;
}

function validate(r: OrderRequest) {
  if (!config.tradingEnabled)
    throw new DeskError("TRADING_DISABLED", "Ordens reais desligadas (TRADING_ENABLED=0 no .dev.vars)", 403);
  if (!r.clientId || !r.assetId) throw new DeskError("BAD_REQUEST", "clientId e assetId são obrigatórios");
  if (r.side !== "BUY" && r.side !== "SELL") throw new DeskError("BAD_REQUEST", "side inválido");
  if (!(r.limitPrice > 0 && r.limitPrice < 1)) throw new DeskError("BAD_REQUEST", "Preço limite inválido");
  if (r.orderType === "LIMIT" && r.side !== "BUY") throw new DeskError("BAD_REQUEST", "Ordem limite só para compra");
  if (r.side === "BUY") {
    if (!(r.amount && r.amount > 0)) throw new DeskError("BAD_REQUEST", "Valor da compra inválido");
    if (r.amount > config.maxOrderUsd)
      throw new DeskError("MAX_ORDER", `Acima do limite de segurança (US$ ${config.maxOrderUsd})`);
  } else {
    if (!(r.shares && r.shares > 0)) throw new DeskError("BAD_REQUEST", "Quantidade de shares inválida");
    if (r.shares * r.limitPrice > config.maxOrderUsd * 4)
      throw new DeskError("MAX_ORDER", "Venda acima do limite de segurança");
  }
}

async function execute(r: OrderRequest): Promise<OrderResult> {
  const t0 = performance.now();
  try {
    validate(r);
    const client = getSecure();
    const market = findMarketByAsset(r.assetId);
    const tick = market?.tickSize ?? 0.01;
    const orderType = r.orderType === "FOK" ? OrderType.FOK : OrderType.FAK;
    const builder = config.builderCode ? { builderCode: config.builderCode } : {};

    if (r.orderType === "LIMIT") return await executeLimit(r, tick, t0, builder);

    // Venda: nunca pedir mais shares do que a carteira tem de verdade (evita vender duas vezes a mesma posição).
    let shares = r.shares ?? 0;
    if (r.side === "SELL") {
      // Se a consulta falhar, segue com o pedido original (a CLOB ainda barra excesso).
      const held = await tokenBalance(r.assetId).catch((e) => {
        log.warn(`saldo do token indisponível: ${describeError(e)}`);
        return Infinity;
      });
      if (held < MIN_SELL) throw nothingToSell(held);
      if (shares > held) {
        log.info(`VENDA ajustada ao saldo real: ${shares} → ${floor2(held)} sh`);
        shares = floor2(held);
      }
      balCache.delete(r.assetId);
    } else balCache.delete(r.assetId);

    const { result, timings } = await withTimings(() =>
      r.side === "BUY"
        ? client.placeMarketOrder({
            assetId: r.assetId,
            side: OrderSide.BUY,
            amount: r.amount!,
            maxPrice: roundToTick(r.limitPrice, tick, "up"),
            orderType,
            ...builder,
          })
        : client.placeMarketOrder({
            assetId: r.assetId,
            side: OrderSide.SELL,
            shares,
            minPrice: roundToTick(r.limitPrice, tick, "down"),
            orderType,
            ...builder,
          }),
    );
    let ms = +(performance.now() - t0).toFixed(1);
    refreshAccount();
    // A lista de posições da data-api demora alguns segundos para refletir o fill:
    // atualiza de novo depois, para a posição vendida sair da mesa sem esperar o ciclo normal.
    if (result.ok) for (const d of [2_500, 6_000, 12_000]) setTimeout(() => refreshAccount().catch(() => {}), d);
    if (!result.ok) {
      log.warn(`ORDEM REJEITADA ${r.side} ${r.assetId.slice(0, 10)}… ${result.code}: ${result.message} (${ms}ms)`);
      return { clientId: r.clientId, ok: false, code: String(result.code), error: friendly(result.message), ms, timings };
    }
    let making = Number(result.makingAmount);
    let taking = Number(result.takingAmount);
    let status = String(result.status);
    // Mercados de esporte têm atraso de matching: a ordem volta "delayed" com 0 executado e só casa uns segundos depois.
    // Antes a mesa tratava isso como "nada executado". Agora esperamos o resultado real da ordem.
    if (/^delayed$/i.test(status) && result.orderId) {
      const fin = await waitDelayed(String(result.orderId), r, t0);
      if (fin) ({ making, taking, status } = fin);
      ms = +(performance.now() - t0).toFixed(1);
    }
    const filledShares = r.side === "BUY" ? taking : making;
    const spent = r.side === "BUY" ? making : taking;
    log.info(
      `ORDEM ${r.side} ${status} ${filledShares.toFixed(2)} sh por $${spent.toFixed(2)} em ${ms}ms [${timings
        .map((t) => `${t.path} ${t.ms}ms`)
        .join(", ")}]`,
    );
    return {
      clientId: r.clientId,
      ok: true,
      orderId: String(result.orderId),
      status,
      filledShares,
      spent,
      avgPrice: filledShares > 0 ? spent / filledShares : undefined,
      ms,
      timings,
    };
  } catch (e) {
    const ms = +(performance.now() - t0).toFixed(1);
    const code = e instanceof DeskError ? e.code : ((e as any)?.name ?? "ERROR");
    const msg = describeError(e);
    log.warn(`ORDEM FALHOU ${code}: ${msg} (${ms}ms)`);
    return { clientId: r.clientId, ok: false, code, error: friendly(msg), ms, timings: [] };
  }
}

/** Compra limitada que fica no book (GTC + post-only). Se cruzaria o spread, é rejeitada em vez de executar. */
async function executeLimit(r: OrderRequest, tick: number, t0: number, builder: object): Promise<OrderResult> {
  const client = getSecure();
  const price = roundToTick(r.limitPrice, tick, "down");
  const size = Math.floor((r.amount! / price) * 100) / 100;
  if (!(size > 0)) throw new DeskError("BAD_REQUEST", "Quantidade inválida");
  // A Polymarket exige um mínimo de shares por ordem limite (orderMinSize, hoje 5). Barramos antes de enviar.
  const minSize = findMarketByAsset(r.assetId)?.minSize ?? 5;
  if (size < minSize)
    throw new DeskError(
      "MIN_SIZE",
      `Ordem limite precisa de no mínimo ${minSize} shares: ${r.amount} a ${(price * 100).toFixed(1)}¢ dá só ${size} shares. Use stake de pelo menos ${(Math.ceil(minSize * price * 100) / 100).toFixed(2)} neste preço.`,
    );
  const { result, timings } = await withTimings(() =>
    client.placeLimitOrder({ assetId: r.assetId, side: OrderSide.BUY, price, size, postOnly: true, ...builder }),
  );
  const ms = +(performance.now() - t0).toFixed(1);
  // Ordem no book: entra na lista de ordens abertas já (o "meu $" aparece sem esperar outra ida ao CLOB).
  if (result.ok && /^live$/i.test(String(result.status)) && result.orderId)
    addLocalOrder({
      id: String(result.orderId),
      assetId: r.assetId,
      conditionId: findMarketByAsset(r.assetId)?.conditionId ?? "",
      side: "BUY",
      price,
      size,
      matched: 0,
      remaining: size,
      createdAt: new Date().toISOString(),
    });
  refreshOpenOrders();
  refreshAccount();
  if (!result.ok) {
    log.warn(`LIMITE REJEITADA ${r.assetId.slice(0, 10)}… ${result.code}: ${result.message} (${ms}ms)`);
    return { clientId: r.clientId, ok: false, code: String(result.code), error: friendly(result.message), ms, timings };
  }
  log.info(`LIMITE BUY ${size} sh @ ${price} ${result.status} em ${ms}ms`);
  return {
    clientId: r.clientId,
    ok: true,
    orderId: String(result.orderId),
    status: String(result.status),
    filledShares: Number(result.takingAmount) || 0,
    spent: Number(result.makingAmount) || 0,
    limitShares: size,
    limitPrice: price,
    ms,
    timings,
  };
}

export function placeOrder(r: OrderRequest): Promise<OrderResult> {
  const done = recent.get(r.clientId);
  if (done) return Promise.resolve(done);
  const running = inflight.get(r.clientId);
  if (running) return running;
  const p = execute(r).then((res) => {
    inflight.delete(r.clientId);
    recent.set(r.clientId, res);
    setTimeout(() => recent.delete(r.clientId), 60_000);
    return res;
  });
  inflight.set(r.clientId, p);
  return p;
}

// ---------- pré-aquecimento ----------
// O SDK monta cada ordem com um cache interno (assetId → conditionId → tick/negRisk/fees, válido por 10 min).
// Cache frio = 2 idas extras ao CLOB (/markets-by-token + /clob-markets, ~130 ms) na hora do clique.
// Para aquecer exatamente esse cache, criamos e assinamos uma ordem localmente SEM postar (nada vai ao book).
const WARM_TTL_MS = 8 * 60_000; // re-aquece antes do cache do SDK expirar (10 min)
const WARM_KEEP_MS = 3 * 60 * 60_000; // mantém aquecidos mercados pedidos nas últimas 3 h
const warmRequested = new Map<string, number>(); // assetId → último pedido
const warmedAt = new Map<string, number>();

async function warmOne(assetId: string) {
  const c = getSecure();
  const t0 = performance.now();
  const { timings } = await withTimings(() =>
    createMarketOrder(c, { assetId, side: OrderSide.BUY, amount: 1, maxPrice: 0.5, orderType: OrderType.FAK }).catch(() => null),
  );
  warmedAt.set(assetId, Date.now());
  if (timings.length) log.debug(`aquecido ${assetId.slice(0, 10)}… em ${(performance.now() - t0).toFixed(0)}ms`);
}

/** Pré-aquece metadados do mercado (tick, neg risk, fees) antes do primeiro clique. */
export async function warmMarket(assetIds: string[]) {
  const now = Date.now();
  for (const id of assetIds) warmRequested.set(id, now);
  // Um asset por mercado já carrega o mercado inteiro, mas aquecer todos é barato (só assinatura local).
  await Promise.allSettled(
    assetIds.filter((id) => now - (warmedAt.get(id) ?? 0) > WARM_TTL_MS).map(warmOne),
  );
}

export function startWarmLoop() {
  setInterval(() => {
    const now = Date.now();
    for (const [id, at] of warmRequested) {
      if (now - at > WARM_KEEP_MS) {
        warmRequested.delete(id);
        warmedAt.delete(id);
      } else if (now - (warmedAt.get(id) ?? 0) > WARM_TTL_MS) warmOne(id).catch(() => {});
    }
  }, 30_000);
}
