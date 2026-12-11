// Envio de ordens com "atenção total": cada ordem tem um ciclo de vida explícito e nunca fica sem resposta.
//
//   enviando ──▶ processando (atraso de matching) ──▶ enviada
//      │                                              ▲
//      ├──▶ falhou (com motivo; certeza de que nada foi executado → pode tentar de novo)
//      └──▶ verificando (resposta perdida / tempo esgotado) ──▶ enviada | falhou | travada
//
// - Duas fases com tempo máximo: preparar/assinar (nada sai do servidor) e enviar (POST /order).
//   Tempo esgotado antes do POST = certeza de "não enviada"; depois do POST = "verificando".
// - A ordem é assinada antes de enviar e o hash EIP-712 dela (= orderID na CLOB) fica guardado:
//   se a resposta se perder, perguntamos à corretora por esse ID se ela chegou e quanto executou.
// - "travada" = a corretora não respondeu nem à verificação. Dá para verificar de novo ou reenviar
//   A MESMA ordem assinada: a corretora/contrato nunca executa o mesmo hash além do tamanho original,
//   então reenviar não duplica.
// - Idempotência por clientId: clique duplo nunca vira ordem dupla.
// - Cada mudança de estado vai ao navegador na hora (WebSocket), além da resposta HTTP.
import { AssetType, OrderSide, OrderType } from "@polymarket/client";
import { createMarketOrder, fetchBalanceAllowance } from "@polymarket/client/actions";
import { config } from "./config";
import { DeskError, describeError, getSecure, runOp, withTimings, type OpCtx, type Timing } from "./poly";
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

/**
 * enviando    = no servidor, preparando/assinando ou aguardando a resposta do POST
 * processando = a corretora aceitou e está casando (mercados de esporte têm atraso de matching)
 * verificando = a resposta do envio se perdeu; perguntando à corretora se a ordem chegou
 * enviada     = resultado final conhecido (executou tudo, parte, nada, ou está no book)
 * falhou      = não executou, com motivo. `sent` diz se chegou à corretora
 * travada     = não foi possível confirmar com a corretora; ver `canRecheck` / `canRepost`
 */
export type OrderState = "enviando" | "processando" | "verificando" | "enviada" | "falhou" | "travada";
export const FINAL_STATES: OrderState[] = ["enviada", "falhou", "travada"];

export type OrderStep = { at: number; msg: string };
export type OrderResult = {
  clientId: string;
  ok: boolean;
  state: OrderState;
  /** true = chegou à corretora; false = certeza de que não chegou; null = desconhecido. */
  sent: boolean | null;
  orderId?: string;
  status?: string;
  filledShares?: number;
  spent?: number;
  avgPrice?: number;
  limitShares?: number; // ordem limite: shares colocadas no book
  limitPrice?: number;
  error?: string; // motivo (falhou / travada)
  code?: string;
  canRetry?: boolean; // certeza de que nada foi executado: pode mandar uma ordem nova
  canRecheck?: boolean; // travada: pode perguntar de novo à corretora
  canRepost?: boolean; // travada: pode reenviar a mesma ordem assinada (sem duplicar)
  steps: OrderStep[];
  assetId: string;
  side: "BUY" | "SELL";
  orderType: "FAK" | "FOK" | "LIMIT";
  startedAt: number;
  ms: number;
  timings: Timing[];
  /** Onde o tempo foi (ms): preparar+assinar, POST até a resposta, espera na corretora (atraso do mercado + detecção), leitura dos fills. */
  phases?: OrderPhases;
};
export type OrderPhases = {
  prep?: number;
  post?: number;
  hold?: number; // aceita "delayed" → resultado conhecido (inclui o atraso obrigatório do mercado)
  marketDelay?: number; // atraso configurado pela Polymarket neste mercado (secondsDelay)
  fills?: number; // resultado conhecido → preço médio calculado
  via?: "resposta" | "ws" | "consulta";
};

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


// ---------- ciclo de vida ----------
const PREP_MS = 5_000; // preparar + assinar (+ saldo do token na venda). Nada sai do servidor nesta fase.
const POST_MS = 8_000; // POST /order até a resposta da corretora
const DELAY_WAIT_MS = 12_000; // ordem "delayed": espera o resultado real antes de responder
const RECON_MS = 12_000; // resposta perdida: quanto tempo perguntamos à corretora antes de declarar "travada"
const NOT_FOUND_CONFIRM_MS = 6_000; // corretora diz "não conheço essa ordem" por este tempo = não chegou
const KEEP_MS = 30 * 60_000; // histórico de ordens em memória (status / idempotência)

type Track = {
  view: OrderResult;
  req: OrderRequest;
  t0: number; // performance.now() do início
  signed?: unknown; // ordem assinada (para reenviar a mesma, sem duplicar)
  hash?: string; // orderID calculado na assinatura
  tick: number;
  busy?: Promise<OrderResult>; // verificação/reenvio em andamento
  // marcas de tempo (performance.now) para o detalhamento por etapa
  tSigned?: number;
  tAccepted?: number;
  tResolved?: number;
};
const tracks = new Map<string, Track>();
const listeners = new Set<(r: OrderResult) => void>();
export const onOrderUpdate = (fn: (r: OrderResult) => void) => (listeners.add(fn), () => listeners.delete(fn));
/** IDs de ordens que sabemos ser de outros envios (para não atribuir o fill de uma à outra na verificação). */
const knownIds = new Set<string>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const short = (id?: string) => (id ? `${id.slice(0, 8)}…${id.slice(-4)}` : "?");

function emit(tr: Track, patch: Partial<OrderResult>, step?: string) {
  const v = tr.view;
  Object.assign(v, patch);
  if (step) {
    v.steps.push({ at: Date.now(), msg: step });
    if (v.steps.length > 30) v.steps.splice(0, v.steps.length - 30);
  }
  v.ms = +(performance.now() - tr.t0).toFixed(1);
  if (v.orderId) knownIds.add(v.orderId);
  const snap = { ...v, steps: [...v.steps], timings: [...v.timings] };
  for (const fn of listeners) {
    try {
      fn(snap);
    } catch {}
  }
  return snap;
}

export function getOrderStatus(clientId: string): OrderResult | null {
  const tr = tracks.get(clientId);
  return tr ? { ...tr.view, steps: [...tr.view.steps] } : null;
}
/** Ordens ainda sem resultado final (para a interface mostrar ao reconectar). */
export function listPendingOrders(): OrderResult[] {
  return [...tracks.values()]
    .filter((t) => t.view.state !== "enviada" && t.view.state !== "falhou")
    .map((t) => ({ ...t.view, steps: [...t.view.steps] }));
}

class PhaseTimeout extends Error {
  constructor(public phase: string, public ms: number) {
    super(`tempo esgotado (${ms / 1000}s) ao ${phase}`);
  }
}
/** Roda `fn` com tempo máximo; ao estourar, aborta as chamadas HTTP da fase (e barra as próximas). */
async function phase<T>(ctx: OpCtx, name: string, ms: number, fn: () => Promise<T>): Promise<T> {
  const ac = new AbortController();
  ctx.signal = ac.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          ac.abort();
          rej(new PhaseTimeout(name, ms));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const withTimeout = <T,>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new PhaseTimeout(what, ms)), ms))]);

/**
 * Erro no POST: a corretora recusou com certeza (4xx / limite de requisições) ou não sabemos (rede, tempo, 5xx, resposta ilegível).
 */
function postErrorIsDefinitive(e: any): boolean {
  if (e instanceof DeskError) return e.code !== "ABORTED";
  const name = String(e?.name ?? "");
  if (name === "RateLimitError" || name === "UserInputError" || name === "SigningError") return true;
  if (name === "RequestRejectedError") {
    const st = Number(e?.status);
    return st >= 400 && st < 500 && st !== 408;
  }
  return false;
}
function plainReason(e: any): string {
  if (e instanceof PhaseTimeout) return e.message;
  const name = String(e?.name ?? "");
  if (name === "TimeoutError") return "a corretora não respondeu a tempo";
  if (name === "TransportError") return `falha de conexão com a corretora (${e?.message ?? ""})`;
  if (name === "RequestAbortedError" || name === "OperationAbortedError" || e?.code === "ABORTED") return "envio interrompido por tempo esgotado";
  if (name === "UnexpectedResponseError") return "a corretora respondeu algo ilegível";
  if (name === "RequestRejectedError" && Number(e?.status) >= 500) return `corretora instável (HTTP ${e.status})`;
  return describeError(e);
}

/** Pergunta à corretora por uma ordem. undefined = não encontrada; lança se não deu para perguntar. */
async function lookupOrder(orderId: string): Promise<any | undefined> {
  try {
    const o = await withTimeout(getSecure().fetchOrder({ orderId }), 3_000, "consultar a ordem");
    return o ?? undefined;
  } catch (e: any) {
    const st = Number(e?.status);
    if (st === 404 || /not.?found|no order|does not exist/i.test(String(e?.message ?? ""))) return undefined;
    // Algumas versões da CLOB respondem `null` para ordem desconhecida: o SDK acusa resposta incompatível.
    if (String(e?.name) === "UnexpectedResponseError") return undefined;
    throw e;
  }
}

/**
 * Executado de verdade numa ordem da CLOB, pelos fills (preço de cada maker); sem eles, o preço limite como estimativa.
 * making/taking no sentido da resposta da CLOB: venda = shares dadas / USD recebidos; compra = USD / shares.
 */
async function fillsOf(o: any, r: OrderRequest, since: number) {
  const shares = Number(o.sizeMatched) || 0;
  let usd = 0,
    got = 0;
  if (shares > 0) {
    try {
      const page = await withTimeout(getSecure().listAccountTrades({ after: String(since) }).firstPage(), 4_000, "ler os fills");
      for (const t of page.items as any[]) {
        if (String(t.takerOrderId) !== String(o.id ?? "") || /FAILED/i.test(String(t.status ?? ""))) continue;
        for (const m of t.makerOrders ?? []) {
          const amt = Number(m.matchedAmount) || 0;
          const p = String(m.assetId ?? m.tokenId) === r.assetId ? Number(m.price) : 1 - Number(m.price);
          got += amt;
          usd += amt * p;
        }
      }
    } catch (e) {
      log.warn(`fills da ordem: ${describeError(e)}`);
    }
    if (got < shares - 1e-6) usd += (shares - got) * Number(o.price || r.limitPrice);
  }
  return r.side === "SELL" ? { making: shares, taking: usd } : { making: usd, taking: shares };
}

const pendingStatus = (s: string) => /^(delayed|live|unmatched_delayed|pending)$/i.test(s);

/** Marca a ordem como executada (market) a partir de making/taking. */
function settleMarket(tr: Track, orderId: string, status: string, making: number, taking: number, step: string) {
  const r = tr.req;
  const filledShares = r.side === "BUY" ? taking : making;
  const spent = r.side === "BUY" ? making : taking;
  const now = performance.now();
  const ph = phasesOf(tr, now);
  tr.view.phases = ph;
  refreshAccount().catch(() => {});
  // A lista de posições da data-api demora alguns segundos para refletir o fill.
  if (filledShares > 0) for (const d of [2_500, 6_000, 12_000]) setTimeout(() => refreshAccount().catch(() => {}), d);
  log.info(
    `ORDEM ${r.side} ${short(orderId)} ${status} ${filledShares.toFixed(2)} sh por $${spent.toFixed(2)} em ${(performance.now() - tr.t0).toFixed(0)}ms [${tr.view.timings
      .map((t) => `${t.path} ${t.ms}ms`)
      .join(", ")}] etapas: preparo ${ph.prep ?? "?"} · POST ${ph.post ?? "?"}${ph.hold != null ? ` · espera na corretora ${ph.hold} (atraso do mercado ${ph.marketDelay ?? 0})` : ""}${ph.fills != null ? ` · fills ${ph.fills} via ${ph.via}` : ""}`,
  );
  return emit(
    tr,
    {
      ok: true,
      state: "enviada",
      sent: true,
      orderId,
      status,
      filledShares,
      spent,
      avgPrice: filledShares > 0 ? spent / filledShares : undefined,
      error: undefined,
      code: undefined,
      canRetry: filledShares <= 0, // nada executado (FAK sem liquidez): pode tentar de novo
      canRecheck: false,
      canRepost: false,
    },
    step,
  );
}

function phasesOf(tr: Track, now: number): OrderPhases {
  const r1 = (x: number) => Math.round(x);
  const ph: OrderPhases = { ...(tr.view.phases ?? {}) };
  if (tr.tSigned != null) ph.prep = r1(tr.tSigned - tr.t0);
  if (tr.tSigned != null && tr.tAccepted != null) ph.post = r1(tr.tAccepted - tr.tSigned);
  if (tr.tAccepted != null && tr.tResolved != null) {
    ph.hold = r1(tr.tResolved - tr.tAccepted);
    ph.fills = r1(now - tr.tResolved);
  }
  const d = findMarketByAsset(tr.req.assetId)?.delaySec ?? 0;
  if (ph.hold != null) ph.marketDelay = d * 1000;
  ph.via ??= "resposta";
  return ph;
}

function fail(tr: Track, p: { code: string; error: string; sent: boolean | null; step?: string; status?: string }) {
  log.warn(`ORDEM FALHOU ${tr.req.side} ${tr.req.assetId.slice(0, 10)}… ${p.code}: ${p.error} (${(performance.now() - tr.t0).toFixed(0)}ms)`);
  return emit(
    tr,
    {
      ok: false,
      state: "falhou",
      sent: p.sent,
      code: p.code,
      error: p.error,
      status: p.status,
      canRetry: true,
      canRecheck: false,
      canRepost: false,
    },
    p.step ?? `falhou: ${p.error}`,
  );
}

function stuck(tr: Track, why: string) {
  const error = `Sem confirmação da corretora (${why}). A ordem pode ou não ter sido executada: verifique de novo ou reenvie a mesma ordem (não duplica).`;
  log.error(`ORDEM TRAVADA ${tr.req.side} ${tr.req.assetId.slice(0, 10)}… ${short(tr.hash)}: ${why}`);
  return emit(
    tr,
    { ok: false, state: "travada", sent: null, code: "UNCONFIRMED", error, canRetry: false, canRecheck: true, canRepost: !!tr.signed },
    `travada: ${why}`,
  );
}

/** Resposta da corretora ao POST (ou ao reenvio). */
async function handleResponse(tr: Track, res: any): Promise<OrderResult> {
  const r = tr.req;
  if (!res?.ok) {
    const msg = String(res?.message ?? res?.code ?? "recusada");
    // Reenvio da mesma ordem que a corretora já tinha: não é erro, é sinal de que chegou. Confere pelo ID.
    if (tr.hash && /duplicat|already/i.test(msg)) return reconcile(tr, "a corretora já tinha essa ordem");
    return fail(tr, { code: String(res?.code ?? "REJECTED"), error: friendly(msg), sent: true, step: `corretora recusou: ${msg}` });
  }
  const orderId = String(res.orderId ?? tr.hash ?? "");
  if (tr.hash && orderId && tr.hash.toLowerCase() !== orderId.toLowerCase())
    log.warn(`hash calculado ${short(tr.hash)} ≠ orderID da corretora ${short(orderId)} (verificação por ID pode falhar)`);
  tr.tAccepted ??= performance.now();
  emit(tr, { sent: true, orderId, status: String(res.status) }, `corretora aceitou (${res.status})`);

  if (r.orderType === "LIMIT") {
    const size = tr.view.limitShares ?? 0;
    const price = tr.view.limitPrice ?? r.limitPrice;
    if (/^live$/i.test(String(res.status)) && orderId)
      addLocalOrder({
        id: orderId,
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
    refreshAccount().catch(() => {});
    log.info(`LIMITE BUY ${size} sh @ ${price} ${res.status} em ${(performance.now() - tr.t0).toFixed(0)}ms`);
    return emit(
      tr,
      { ok: true, state: "enviada", filledShares: Number(res.takingAmount) || 0, spent: Number(res.makingAmount) || 0, canRetry: false },
      /^live$/i.test(String(res.status)) ? "no book" : String(res.status),
    );
  }

  const status = String(res.status);
  if (!pendingStatus(status))
    return settleMarket(tr, orderId, status, Number(res.makingAmount), Number(res.takingAmount), `executada: ${status}`);

  // Mercados de esporte: a ordem volta "delayed" com 0 executado e só casa uns segundos depois.
  const delaySec = findMarketByAsset(r.assetId)?.delaySec ?? 0;
  emit(
    tr,
    { state: "processando" },
    delaySec > 0
      ? `Polymarket segura a ordem por ${delaySec} s antes de casar (regra do mercado ao vivo)`
      : "corretora processando (atraso de matching do mercado)",
  );
  return followPending(tr, orderId, DELAY_WAIT_MS);
}

// ---------- fills pelo canal "user" da Polymarket (WebSocket) ----------
// O fill de uma ordem a mercado chega pelo WebSocket no instante em que casa, com o preço de cada maker.
// Usamos isso para (1) acordar a consulta na hora certa e (2) dispensar a ida extra ao REST de trades.
const wsTrades = new Map<string, { at: number; trades: Map<string, any[]> }>(); // orderId (minúsc.) → tradeId → makerOrders
const wsWaiters = new Map<string, Set<() => void>>();
/** Recebe os eventos do canal "user" (ligado no index). */
export function feedUserEvent(evt: any) {
  if ((evt?.type ?? evt?.event_type) !== "trade") return;
  const p = evt.payload ?? evt;
  const id = String(p.takerOrderId ?? p.taker_order_id ?? "").toLowerCase();
  if (!id || /FAILED/i.test(String(p.status ?? ""))) return;
  const tid = String(p.id ?? `${p.matchedAt ?? ""}`);
  let e = wsTrades.get(id);
  if (!e) {
    e = { at: Date.now(), trades: new Map() };
    wsTrades.set(id, e);
    setTimeout(() => wsTrades.delete(id), 5 * 60_000);
  }
  e.trades.set(tid, (p.makerOrders ?? p.maker_orders ?? []) as any[]);
  for (const fn of wsWaiters.get(id) ?? []) fn();
}
/** Fills do WebSocket para esta ordem, se batem com o executado informado pela corretora. */
function fillsFromWs(orderId: string, sizeMatched: number, r: OrderRequest) {
  const e = wsTrades.get(orderId.toLowerCase());
  if (!e) return null;
  let got = 0,
    usd = 0;
  for (const makers of e.trades.values())
    for (const m of makers) {
      const amt = Number(m.matchedAmount ?? m.matched_amount) || 0;
      const p = String(m.assetId ?? m.asset_id ?? m.tokenId) === r.assetId ? Number(m.price) : 1 - Number(m.price);
      got += amt;
      usd += amt * p;
    }
  if (Math.abs(got - sizeMatched) > 1e-4) return null;
  return r.side === "SELL" ? { making: got, taking: usd } : { making: usd, taking: got };
}
/** Espera `ms` ou até chegar um evento do WebSocket para esta ordem (o que vier primeiro). */
function waitWs(orderId: string, ms: number): Promise<void> {
  const id = orderId.toLowerCase();
  return new Promise((res) => {
    let set = wsWaiters.get(id);
    if (!set) wsWaiters.set(id, (set = new Set()));
    const done = () => {
      clearTimeout(t);
      set!.delete(done);
      if (!set!.size) wsWaiters.delete(id);
      res();
    };
    const t = setTimeout(done, Math.max(0, ms));
    set.add(done);
  });
}

const POLL_MS = 100; // intervalo entre consultas perto do fim do atraso (cada consulta ainda leva ~1 RTT)
const EARLY_MS = 120; // começa a consultar um pouco antes do fim do atraso configurado
const WS_FILLS_WAIT_MS = 250; // resultado conhecido sem fill no WebSocket: espera isso antes de ler os fills via REST

/** Acompanha uma ordem aceita até sair de "delayed". Se passar do tempo, responde "processando" e continua em segundo plano. */
async function followPending(tr: Track, orderId: string, waitMs: number, background = false): Promise<OrderResult> {
  const since = Math.floor(tr.view.startedAt / 1000) - 30;
  const until = performance.now() + waitMs;
  // A Polymarket só casa depois do atraso do mercado: consultar antes disso é desperdício.
  const delayMs = (findMarketByAsset(tr.req.assetId)?.delaySec ?? 0) * 1000;
  const firstAt = (tr.tAccepted ?? performance.now()) + delayMs - EARLY_MS;
  if (!background) await waitWs(orderId, firstAt - performance.now());
  while (performance.now() < until) {
    const o = await lookupOrder(orderId).catch(() => undefined);
    if (o && !pendingStatus(String(o.status))) {
      tr.tResolved ??= performance.now();
      const shares = Number(o.sizeMatched) || 0;
      let f = shares > 0 ? fillsFromWs(orderId, shares, tr.req) : { making: 0, taking: 0 };
      let via: OrderPhases["via"] = "ws";
      if (!f) {
        await waitWs(orderId, WS_FILLS_WAIT_MS);
        f = fillsFromWs(orderId, shares, tr.req);
      }
      if (!f) {
        via = "consulta";
        f = await fillsOf({ ...o, id: orderId }, tr.req, since);
      }
      tr.view.phases = { ...(tr.view.phases ?? {}), via };
      return settleMarket(tr, orderId, `${String(o.status).toLowerCase()} (após atraso)`, f.making, f.taking, `resultado após atraso: ${o.status}`);
    }
    await waitWs(orderId, background ? 1_000 : POLL_MS);
  }
  if (background) {
    log.warn(`ORDEM ${short(orderId)} ainda em processamento na corretora após ${(performance.now() - tr.t0) / 1000}s`);
    return stuck(tr, "a corretora não concluiu a ordem em 1 min");
  }
  // Responde já (a mesa destrava) e continua acompanhando; o resultado chega pelo WebSocket.
  const snap = emit(tr, {}, `ainda processando após ${waitMs / 1000}s; acompanhando em segundo plano`);
  followPending(tr, orderId, 60_000, true).catch(() => {});
  return snap;
}

/**
 * Resposta do envio se perdeu: descobre pela corretora se a ordem chegou.
 * - achou → segue como resposta normal (executada / processando / no book);
 * - "não existe" por NOT_FOUND_CONFIRM_MS e nenhum fill com esse ID → não chegou (pode tentar de novo);
 * - não conseguiu perguntar → travada.
 */
async function reconcile(tr: Track, why: string): Promise<OrderResult> {
  emit(tr, { state: "verificando", sent: null }, `sem resposta do envio (${why}); verificando na corretora…`);
  if (!tr.hash) return reconcileByTrades(tr, why);
  const id = tr.hash;
  const r = tr.req;
  const since = Math.floor(tr.view.startedAt / 1000) - 30;
  const t0 = performance.now();
  let firstMiss: number | null = null;
  let lastErr = "";
  while (performance.now() - t0 < RECON_MS) {
    let o: any;
    try {
      o = await lookupOrder(id);
    } catch (e) {
      lastErr = plainReason(e);
      firstMiss = null;
      await sleep(700);
      continue;
    }
    if (o) {
      emit(tr, { sent: true, orderId: id }, `corretora confirma que recebeu a ordem ${short(id)} (${o.status})`);
      if (r.orderType === "LIMIT") {
        refreshOpenOrders();
        const live = /^live$/i.test(String(o.status));
        return emit(tr, { ok: true, state: "enviada", status: String(o.status), filledShares: Number(o.sizeMatched) || 0, canRetry: false, canRecheck: false, canRepost: false }, live ? "no book" : String(o.status));
      }
      if (pendingStatus(String(o.status))) {
        emit(tr, { state: "processando" }, "corretora processando (atraso de matching do mercado)");
        return followPending(tr, id, Math.max(3_000, RECON_MS - (performance.now() - t0)));
      }
      const f = await fillsOf({ ...o, id }, r, since);
      return settleMarket(tr, id, String(o.status).toLowerCase(), f.making, f.taking, "resultado confirmado pela corretora");
    }
    // Não encontrada. Antes de concluir, procura fills com esse ID (ordem FAK encerrada pode sumir da consulta).
    firstMiss ??= performance.now();
    if (performance.now() - firstMiss >= NOT_FOUND_CONFIRM_MS) {
      const viaTrades = await tradesFor(r, since, (t) => String(t.takerOrderId) === id).catch(() => null);
      if (viaTrades === null) {
        lastErr = "não deu para ler os fills";
        firstMiss = null;
        continue;
      }
      if (viaTrades.shares > 0) {
        const making = r.side === "SELL" ? viaTrades.shares : viaTrades.usd;
        const taking = r.side === "SELL" ? viaTrades.usd : viaTrades.shares;
        return settleMarket(tr, id, "matched", making, taking, "fills encontrados com o ID da ordem");
      }
      watchLate(tr, id);
      return fail(tr, {
        code: "NOT_SENT",
        sent: false,
        error: `A ordem não chegou à corretora (${why}). Confirmado com a corretora: nada foi executado.`,
        step: "corretora não conhece a ordem e não há fills: não chegou",
      });
    }
    await sleep(800);
  }
  return stuck(tr, lastErr || why);
}

/** Sem hash (não deveria acontecer): procura fills deste lado/asset desde o envio que não sejam de outra ordem conhecida. */
async function reconcileByTrades(tr: Track, why: string): Promise<OrderResult> {
  const r = tr.req;
  const since = Math.floor(tr.view.startedAt / 1000) - 5;
  const t0 = performance.now();
  let lastErr = "";
  while (performance.now() - t0 < RECON_MS) {
    const got = await tradesFor(r, since, (t) => !knownIds.has(String(t.takerOrderId))).catch((e) => ((lastErr = plainReason(e)), null));
    if (got && got.shares > 0) {
      const making = r.side === "SELL" ? got.shares : got.usd;
      const taking = r.side === "SELL" ? got.usd : got.shares;
      return settleMarket(tr, got.orderId ?? "", "matched", making, taking, "fills encontrados na conta após o envio");
    }
    await sleep(1_500);
  }
  return stuck(tr, lastErr || `${why}; sem ID da ordem para confirmar`);
}

/** Soma fills (como taker) da conta neste asset/lado desde `since` que passem no filtro. */
async function tradesFor(r: OrderRequest, since: number, match: (t: any) => boolean) {
  const page = await withTimeout(getSecure().listAccountTrades({ after: String(since) }).firstPage(), 4_000, "ler os fills");
  let shares = 0,
    usd = 0,
    orderId: string | undefined;
  for (const t of page.items as any[]) {
    if (/FAILED/i.test(String(t.status ?? "")) || !match(t)) continue;
    if (String(t.side ?? "").toUpperCase() !== r.side) continue;
    for (const m of t.makerOrders ?? []) {
      const amt = Number(m.matchedAmount) || 0;
      const p = String(m.assetId ?? m.tokenId) === r.assetId ? Number(m.price) : 1 - Number(m.price);
      if (String(t.assetId ?? t.asset_id ?? r.assetId) !== r.assetId) continue;
      shares += amt;
      usd += amt * p;
    }
    orderId ??= String(t.takerOrderId);
  }
  return { shares, usd, orderId };
}

/** Depois de declarar "não chegou", confere mais duas vezes: se a ordem aparecer (muito raro), avisa na hora. */
function watchLate(tr: Track, id: string) {
  for (const d of [20_000, 60_000])
    setTimeout(async () => {
      if (tr.view.state !== "falhou" || tr.view.sent !== false) return;
      const o = await lookupOrder(id).catch(() => undefined);
      if (!o) return;
      log.error(`ORDEM ${short(id)} declarada "não chegou" apareceu na corretora (${o.status})`);
      emit(tr, { sent: true }, `ATENÇÃO: a ordem apareceu na corretora depois (${o.status})`);
      if (pendingStatus(String(o.status))) return void followPending(tr, id, 30_000, true).catch(() => {});
      const f = await fillsOf({ ...o, id }, tr.req, Math.floor(tr.view.startedAt / 1000) - 30);
      settleMarket(tr, id, String(o.status).toLowerCase(), f.making, f.taking, "resultado tardio confirmado pela corretora");
    }, d);
}

// ---------- envio ----------
async function execute(tr: Track): Promise<OrderResult> {
  const r = tr.req;
  const ctx: OpCtx = { timings: tr.view.timings };
  try {
    validate(r);
    const client = getSecure();
    const market = findMarketByAsset(r.assetId);
    const tick = market?.tickSize ?? 0.01;
    tr.tick = tick;
    const builder = config.builderCode ? { builderCode: config.builderCode } : {};

    // ---- fase 1: preparar e assinar (nada sai do servidor) ----
    const signed = await runOp(ctx, () =>
      phase(ctx, "preparar a ordem", PREP_MS, async () => {
        if (r.orderType === "LIMIT") {
          const price = roundToTick(r.limitPrice, tick, "down");
          const size = Math.floor((r.amount! / price) * 100) / 100;
          if (!(size > 0)) throw new DeskError("BAD_REQUEST", "Quantidade inválida");
          // A Polymarket exige um mínimo de shares por ordem limite (orderMinSize, hoje 5). Barramos antes de enviar.
          const minSize = market?.minSize ?? 5;
          if (size < minSize)
            throw new DeskError(
              "MIN_SIZE",
              `Ordem limite precisa de no mínimo ${minSize} shares: ${r.amount} a ${(price * 100).toFixed(1)}¢ dá só ${size} shares. Use stake de pelo menos ${(Math.ceil(minSize * price * 100) / 100).toFixed(2)} neste preço.`,
            );
          tr.view.limitShares = size;
          tr.view.limitPrice = price;
          return client.createLimitOrder({ assetId: r.assetId, side: OrderSide.BUY, price, size, postOnly: true, ...builder } as any);
        }
        const orderType = r.orderType === "FOK" ? OrderType.FOK : OrderType.FAK;
        if (r.side === "BUY") {
          balCache.delete(r.assetId);
          return client.createMarketOrder({ assetId: r.assetId, side: OrderSide.BUY, amount: r.amount!, maxPrice: roundToTick(r.limitPrice, tick, "up"), orderType, ...builder });
        }
        // Venda: nunca pedir mais shares do que a carteira tem de verdade (evita vender duas vezes a mesma posição).
        let shares = r.shares ?? 0;
        const held = await tokenBalance(r.assetId).catch((e) => {
          log.warn(`saldo do token indisponível: ${describeError(e)}`);
          return Infinity; // segue com o pedido original (a CLOB ainda barra excesso)
        });
        if (held < MIN_SELL) throw nothingToSell(held);
        if (shares > held) {
          log.info(`VENDA ajustada ao saldo real: ${shares} → ${floor2(held)} sh`);
          shares = floor2(held);
        }
        balCache.delete(r.assetId);
        return client.createMarketOrder({ assetId: r.assetId, side: OrderSide.SELL, shares, minPrice: roundToTick(r.limitPrice, tick, "down"), orderType, ...builder });
      }),
    );
    tr.signed = signed;
    tr.hash = ctx.orderHash;
    tr.tSigned = performance.now();
    if (tr.hash) emit(tr, { orderId: tr.hash }, `assinada (ID ${short(tr.hash)}); enviando à corretora…`);
    else emit(tr, {}, "assinada; enviando à corretora…");

    // ---- fase 2: enviar ----
    let res: any;
    try {
      res = await runOp(ctx, () => phase(ctx, "enviar à corretora", POST_MS, () => client.postOrder(signed as any)));
    } catch (e) {
      if (!ctx.posted)
        return fail(tr, { code: "NOT_SENT", sent: false, error: `Não enviada: ${plainReason(e)}. Nada foi executado.` });
      if (postErrorIsDefinitive(e)) {
        const msg = describeError(e);
        return fail(tr, { code: String((e as any)?.name ?? "REJECTED"), sent: true, error: friendly(msg), step: `corretora recusou: ${msg}` });
      }
      return reconcile(tr, plainReason(e));
    }
    return handleResponse(tr, res);
  } catch (e) {
    // Erro antes do POST (validação, saldo, assinatura, tempo esgotado preparando): certeza de que nada foi enviado.
    const code = e instanceof DeskError ? e.code : e instanceof PhaseTimeout ? "PREP_TIMEOUT" : String((e as any)?.name ?? "ERROR");
    const msg = e instanceof PhaseTimeout ? `${e.message}. Nada foi enviado à corretora.` : friendly(describeError(e));
    return fail(tr, { code, sent: false, error: msg });
  }
}

function newTrack(r: OrderRequest): Track {
  const view: OrderResult = {
    clientId: r.clientId,
    ok: false,
    state: "enviando",
    sent: false,
    steps: [{ at: Date.now(), msg: "recebida pelo servidor" }],
    assetId: r.assetId,
    side: r.side,
    orderType: r.orderType ?? "FAK",
    startedAt: Date.now(),
    ms: 0,
    timings: [],
  };
  const tr: Track = { view, req: r, t0: performance.now(), tick: 0.01 };
  tracks.set(r.clientId, tr);
  setTimeout(() => tracks.delete(r.clientId), KEEP_MS);
  emit(tr, {});
  return tr;
}

export function placeOrder(r: OrderRequest): Promise<OrderResult> {
  const tr = tracks.get(r.clientId);
  if (tr) return tr.busy ?? Promise.resolve(getOrderStatus(r.clientId)!);
  const t = newTrack(r);
  t.busy = execute(t).finally(() => (t.busy = undefined));
  return t.busy;
}

/** Ordem travada: pergunta de novo à corretora. */
export function recheckOrder(clientId: string): Promise<OrderResult> {
  const tr = tracks.get(clientId);
  if (!tr) throw new DeskError("NOT_FOUND", "Ordem desconhecida (o servidor pode ter reiniciado)", 404);
  if (tr.busy) return tr.busy;
  if (tr.view.state !== "travada") return Promise.resolve(getOrderStatus(clientId)!);
  tr.busy = reconcile(tr, "verificação manual").finally(() => (tr.busy = undefined));
  return tr.busy;
}

/**
 * Ordem travada: reenvia A MESMA ordem assinada. Se a primeira já tinha chegado, a corretora recusa a repetida
 * (ou o contrato limita a execução ao tamanho original): não existe risco de executar duas vezes.
 */
export function repostOrder(clientId: string): Promise<OrderResult> {
  const tr = tracks.get(clientId);
  if (!tr) throw new DeskError("NOT_FOUND", "Ordem desconhecida (o servidor pode ter reiniciado)", 404);
  if (tr.busy) return tr.busy;
  if (tr.view.state !== "travada" || !tr.signed) return Promise.resolve(getOrderStatus(clientId)!);
  tr.busy = (async () => {
    emit(tr, { state: "enviando", canRecheck: false, canRepost: false }, "reenviando a mesma ordem assinada…");
    const ctx: OpCtx = { timings: tr.view.timings };
    try {
      const res = await runOp(ctx, () => phase(ctx, "reenviar à corretora", POST_MS, () => getSecure().postOrder(tr.signed as any)));
      return await handleResponse(tr, res);
    } catch (e) {
      if (ctx.posted && !postErrorIsDefinitive(e)) return reconcile(tr, plainReason(e));
      const msg = describeError(e);
      if (tr.hash && /duplicat|already/i.test(msg)) return reconcile(tr, "a corretora já tinha essa ordem");
      // Recusa no reenvio não prova nada sobre a primeira tentativa: confere pelo ID antes de concluir.
      return reconcile(tr, `reenvio recusado: ${friendly(msg)}`);
    }
  })().finally(() => (tr.busy = undefined));
  return tr.busy;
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
