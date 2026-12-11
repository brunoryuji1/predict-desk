// Ações de trade com feedback imediato (latência medida ponta a ponta).
// Confirmações usam o modal da mesa (components/Confirm), nunca o confirm() do navegador.
import { api, isFinal, onOrder, openOrders as openOrdersNow, unconfirmedOn, type DeskPosition, type OrderResult, type OrderState } from "./api";
import { chainStatus, chainSummary, onChainStatus, pollBalance } from "./live";
import { bestAsk, bestBid, simulateBuy, simulateSell, subscribe, useBook } from "./marketWs";
import { liveToast, prefs, toast, uid } from "./state";
import { fCents, fOdd, fSigned, fUsd } from "./format";
import { ask } from "./components/Confirm";
import { untrack } from "solid-js";
import { createSignal } from "solid-js";

export const [busy, setBusy] = createSignal<Record<string, boolean>>({});
const mark = (k: string, v: boolean) => setBusy((b) => ({ ...b, [k]: v }));
/** assetId → quando a carteira ficou sem shares dele (cashout total). Entradas anteriores somem da mesa na hora. */
export const [soldAt, setSoldAt] = createSignal<Record<string, number>>({});
const markSold = (assetId: string) => setSoldAt((s) => ({ ...s, [assetId]: Date.now() }));

const fPrice = (p: number | null | undefined) => (p != null && p > 0 ? `${fCents(p)} · odd ${fOdd(p)}` : "—");
const fType = () => (prefs.orderType === "FOK" ? "FOK (tudo ou nada)" : "FAK (executa o que der)");

type Live = ReturnType<typeof liveToast>;

// ---------- ciclo de vida da ordem na tela ----------
// Toda ordem tem um resultado explícito: enviada, falhou (com motivo) ou travada (com "Verificar" / "Reenviar").
// A mesa destrava assim que o servidor responde (no máximo ~30 s, mesmo que a corretora não responda).
const STATE_PT: Record<OrderState, string> = {
  enviando: "enviando…",
  processando: "processando na corretora…",
  verificando: "sem resposta, verificando na corretora…",
  enviada: "enviada",
  falhou: "falhou",
  travada: "sem confirmação",
};
const lastStep = (r: OrderResult) => r.steps?.[r.steps.length - 1]?.msg ?? "";
const secs = (t0: number) => `${((performance.now() - t0) / 1000).toFixed(1)} s`;

/**
 * Envia e acompanha uma ordem até o resultado final, num aviso ao vivo.
 * `send` faz a chamada; `onSent` mostra o resultado de uma ordem enviada; `retry` manda uma ordem NOVA
 * (só oferecido quando há certeza de que nada foi executado).
 */
async function sendTracked(o: {
  label: string;
  lt: Live;
  t0: number;
  send: (clientId: string) => Promise<OrderResult>;
  onSent: (r: OrderResult) => void;
  retry?: () => void;
}) {
  const { label, lt, t0 } = o;
  const clientId = uid();
  let lastKey = "";
  let finished = false;
  let cap: number | undefined;
  const progress = (u: OrderResult) =>
    lt.update(u.state === "verificando" ? "err" : "info", `${label}: ${STATE_PT[u.state]}`, `${lastStep(u)} · ${secs(t0)}`);
  const settle = (r: OrderResult) => {
    const key = `${r.state}:${r.steps?.length ?? 0}:${r.local ? 1 : 0}`;
    if (key === lastKey) return;
    lastKey = key;
    if (!isFinal(r.state)) {
      progress(r);
      // Resposta "ainda processando": o resultado vem pelo WebSocket. Se não vier, oferece verificar.
      clearTimeout(cap);
      cap = window.setTimeout(() => !finished && stuckUi({ ...r, state: "travada", error: "A corretora não concluiu a ordem a tempo.", canRecheck: true }), 90_000);
      return;
    }
    finished = true;
    clearTimeout(cap);
    if (r.state === "enviada") return o.onSent(r);
    if (r.state === "falhou") {
      const where =
        r.sent === false ? "Nada foi enviado à corretora." : r.sent ? "A corretora recebeu e recusou: nada executado." : "";
      lt.update("err", `${label} falhou`, [r.error ?? r.code, where, secs(t0)].filter(Boolean).join(" · "), [
        ...(o.retry && r.canRetry !== false ? [{ label: "Tentar de novo", primary: true, run: () => (lt.close(), o.retry!()) }] : []),
      ]);
      return lt.done(0);
    }
    stuckUi(r);
  };
  const stuckUi = (r: OrderResult) => {
    lt.update("err", `${label}: ${STATE_PT.travada}`, `${r.error ?? "Não foi possível confirmar."} · ${secs(t0)}`, [
      { label: "Verificar de novo", primary: true, run: () => again(() => api.recheckOrder(clientId), "verificando na corretora…") },
      ...(r.canRepost ? [{ label: "Reenviar a mesma ordem", run: () => again(() => api.repostOrder(clientId), "reenviando a mesma ordem…") }] : []),
    ]);
    lt.done(0);
  };
  const again = (fn: () => Promise<OrderResult>, msg: string) => {
    finished = false;
    lastKey = "";
    lt.update("info", `${label}: ${msg}`, "não duplica: é a mesma ordem", []);
    lt.done(120_000);
    fn().then(settle, (e) => stuckUi({ clientId, ok: false, state: "travada", sent: null, ms: 0, timings: [], error: String((e as Error).message), canRecheck: true }));
  };
  const off = onOrder(clientId, (u) => {
    if (finished && isFinal(u.state) && u.state === "enviada") return settle(u); // resultado tardio (ex.: apareceu depois)
    if (!finished) settle(u);
  });
  window.setTimeout(off, 10 * 60_000);
  const r = await o.send(clientId);
  settle(r);
}

/** Antes de enviar: se há ordem sem confirmação neste lado, avisa (enviar outra pode duplicar). */
async function guardUnconfirmed(assetId: string, outcome: string) {
  const open = unconfirmedOn(assetId);
  if (!open.length) return true;
  return ask({
    title: "Ordem anterior sem confirmação",
    subtitle: outcome,
    kind: "danger",
    cancel: "Não enviar",
    view: () => ({
      hero: { label: "Neste lado", value: `${open.length} ordem(ns)`, note: "ainda sem resposta da corretora" },
      rows: open.map((o) => ({ k: o.side === "SELL" ? "Venda" : "Compra", v: o.state === "travada" ? "sem confirmação da corretora" : "verificando na corretora…" })),
      warn: "A ordem anterior pode ter sido executada. Use \"Verificar de novo\" no aviso dela antes, para não entrar duas vezes.",
      confirm: "Enviar outra mesmo assim",
    }),
  });
}

/**
 * Tempo do servidor separado por etapa. Em mercados ao vivo a Polymarket segura a ordem por alguns segundos
 * antes de casar (secondsDelay): esse pedaço é regra da corretora, não rede nem mesa.
 */
export function serverTime(r: OrderResult): string {
  const p = r.phases;
  if (!p || p.hold == null || !p.marketDelay) return `servidor ${Math.round(r.ms)} ms`;
  const send = (p.prep ?? 0) + (p.post ?? 0);
  const ours = Math.max(0, Math.round(r.ms) - send - p.marketDelay);
  return `envio ${send} ms + atraso da Polymarket ${(p.marketDelay / 1000).toLocaleString("pt-PT")} s + confirmação ${ours} ms`;
}

/**
 * Compra a mercado ao vivo: o aviso nasce em "enviando…" no clique e vai sendo atualizado
 * (executada com preço e latência → casada → minerada → confirmada, ou falhou na rede).
 */
function trackBuy(label: string, r: OrderResult, t0: number, lt: Live, retry?: () => void, clicked?: number) {
  const total = Math.round(performance.now() - t0);
  const filled = r.filledShares ?? 0;
  if (filled <= 0) {
    lt.update("info", `${label}: nada executado`, `Sem liquidez até ${clicked != null ? `${fOdd(clicked)} (ou 1 tick pior)` : "o preço limite"} (${r.status}) · ${total} ms`, retry ? [{ label: "Tentar de novo", primary: true, run: () => (lt.close(), retry()) }] : undefined);
    return lt.done(retry ? 12_000 : 5000);
  }
  const head = `${label}: ${fUsd(filled)} sh @ ${r.avgPrice ? fOdd(r.avgPrice) : "—"}`;
  const body = () => `$${fUsd(r.spent ?? 0)}${slipNote(clicked, r.avgPrice)} · ${total} ms (${serverTime(r)}) · ${r.orderId ? chainSummary([r.orderId]) : r.status}`;
  lt.update("ok", head, body());
  if (!r.orderId) return lt.done(5000);
  const id = r.orderId;
  const finish = (st?: string) => {
    off();
    clearTimeout(cap);
    if (st === "FAILED") lt.update("err", `${label}: falhou na rede`, `${fUsd(filled)} sh não entraram na carteira · ${body()}`);
    else lt.update("ok", head, body());
    lt.done(st === "FAILED" ? 0 : 5000);
  };
  const off = onChainStatus((oid, st) => {
    if (oid !== id) return;
    if (st === "CONFIRMED" || st === "FAILED") finish(st);
    else lt.update("ok", head, body());
  });
  const cap = window.setTimeout(() => finish(), 30_000);
  const now = chainStatus(id);
  if (now === "CONFIRMED" || now === "FAILED") finish(now);
}

/** Odd clicada × odd média executada, para o aviso. */
function slipNote(clicked: number | undefined, avg: number | undefined): string {
  if (clicked == null || !avg) return "";
  if (avg > clicked + 1e-6) return ` · clicou ${fOdd(clicked)}, saiu ${fOdd(avg)} (até 1 tick pior)`;
  if (avg < clicked - 1e-6) return ` · clicou ${fOdd(clicked)}, saiu ${fOdd(avg)} (melhor)`;
  return "";
}

/** Tolerância ao clicar numa odd: executa nela, em qualquer odd melhor, ou no máximo 1 tick pior. */
const CLICK_TOLERANCE_TICKS = 1;

/**
 * Compra `stake` USD a mercado (FAK). Clique numa odd: aceita até essa odd + 1 tick pior (preço mais alto);
 * odds melhores sempre executam. Sem odd clicada: melhor ask + slippage das preferências.
 */
export async function buy(assetId: string, outcome: string, tick: number, stake: number, limit?: number) {
  const book = untrack(() => useBook(assetId));
  const best = bestAsk(book);
  const decimals = Math.max(0, Math.round(-Math.log10(tick))) + 1;
  const limitPrice =
    limit != null
      ? Math.min(0.999, Number((limit + CLICK_TOLERANCE_TICKS * tick).toFixed(decimals)))
      : best != null
        ? Math.min(0.999, best + prefs.slippageTicks * tick)
        : null;
  if (!limitPrice) return toast("err", "Sem ofertas de venda neste lado");
  if (!(stake > 0)) return toast("err", "Defina o stake");
  if (prefs.confirmBigOrders > 0 && stake >= prefs.confirmBigOrders) {
    const ok = await ask({
      title: "Confirmar compra",
      subtitle: `${outcome} · a mercado`,
      live: true,
      view: () => {
        const sim = simulateBuy(useBook(assetId), stake);
        return {
          hero: { label: "Stake", value: `$${fUsd(stake)}` },
          rows: [
            { k: "Preço máximo aceito", v: fPrice(limitPrice) },
            { k: "Preço médio estimado", v: fPrice(sim.avg) },
            { k: "Shares estimadas", v: fUsd(sim.shares) },
            { k: "Tipo", v: fType() },
          ],
          warn: sim.unfilled > 1e-6 ? `O book só absorve $${fUsd(stake - sim.unfilled)} agora.` : undefined,
          confirm: `Comprar · $${fUsd(stake)}`,
        };
      },
    });
    if (!ok) return;
  }
  const key = `buy:${assetId}`;
  if (busy()[key]) return;
  if (!(await guardUnconfirmed(assetId, outcome))) return;
  mark(key, true);
  const t0 = performance.now();
  const label = `Compra ${outcome}`;
  const lt = liveToast("info", `${label}: enviando…`, limit != null ? `$${fUsd(stake)} a ${fOdd(limit)} (aceita até ${fOdd(limitPrice)})` : `$${fUsd(stake)} até ${fOdd(limitPrice)}`);
  const retry = () => buy(assetId, outcome, tick, stake, limit);
  try {
    await sendTracked({
      label,
      lt,
      t0,
      retry,
      send: (clientId) => api.order({ clientId, assetId, side: "BUY", amount: stake, limitPrice, orderType: prefs.orderType }),
      onSent: (r) => trackBuy(label, r, t0, lt, retry, limit),
    });
  } catch (e) {
    lt.update("err", `${label} falhou`, String((e as Error).message), [{ label: "Tentar de novo", primary: true, run: () => (lt.close(), retry()) }]);
    lt.done(0);
  } finally {
    mark(key, false);
  }
}

/** Ordem limite de compra no preço `price` (fica no book; post-only: rejeitada se cruzaria o spread). */
export async function placeLimit(assetId: string, outcome: string, price: number, stake: number) {
  if (!(stake > 0)) return toast("err", "Defina o stake");
  if (!(price > 0 && price < 1)) return toast("err", "Preço inválido");
  if (prefs.confirmBigOrders > 0 && stake >= prefs.confirmBigOrders) {
    const ok = await ask({
      title: "Confirmar ordem limite",
      subtitle: `${outcome} · fica no book (post-only)`,
      view: () => ({
        hero: { label: "Stake", value: `$${fUsd(stake)}` },
        rows: [
          { k: "Preço", v: fPrice(price) },
          { k: "Shares", v: fUsd(Math.floor((stake / price) * 100) / 100) },
          { k: "Se ganhar, recebe", v: `$${fUsd(Math.floor((stake / price) * 100) / 100)}` },
        ],
        confirm: `Colocar ordem · $${fUsd(stake)}`,
      }),
    });
    if (!ok) return;
  }
  const key = `limit:${assetId}:${price}`;
  if (busy()[key]) return;
  if (!(await guardUnconfirmed(assetId, outcome))) return;
  mark(key, true);
  const t0 = performance.now();
  const label = `Limite ${outcome}`;
  const lt = liveToast("info", `${label}: enviando…`, `$${fUsd(stake)} a ${fOdd(price)}`);
  const retry = () => placeLimit(assetId, outcome, price, stake);
  try {
    await sendTracked({
      label,
      lt,
      t0,
      retry,
      send: (clientId) => api.order({ clientId, assetId, side: "BUY", amount: stake, limitPrice: price, orderType: "LIMIT" }),
      onSent: (r) => {
        lt.update(
          "ok",
          `${label}: ${fUsd(r.limitShares ?? 0)} sh @ ${fOdd(r.limitPrice ?? price)}`,
          `${/^live$/i.test(r.status ?? "") ? "no book" : r.status} · ${Math.round(performance.now() - t0)} ms (servidor ${Math.round(r.ms)} ms)`,
        );
        lt.done(5000);
        if (r.orderId) watchLimitFills(outcome, r.orderId, r.limitShares ?? 0);
      },
    });
  } catch (e) {
    lt.update("err", `${label} falhou`, String((e as Error).message), [{ label: "Tentar de novo", primary: true, run: () => (lt.close(), retry()) }]);
    lt.done(0);
  } finally {
    mark(key, false);
  }
}

/**
 * Ordem limite no book: cada execução (por outro trader) chega pelo canal "user" e vira um aviso na hora,
 * com o status na rede. A linha da ordem em "Ordens abertas" mostra o % executado.
 */
function watchLimitFills(outcome: string, orderId: string, size: number) {
  let lt: Live | null = null;
  const off = onChainStatus((oid, st) => {
    if (oid !== orderId) return;
    const o = openOrdersNow().find((x) => x.id === orderId);
    const head = `Limite ${outcome}: execução recebida`;
    const body = `${o ? `${fUsd(o.matched)} de ${fUsd(o.size)} sh executadas` : `ordem de ${fUsd(size)} sh`} · ${chainSummary([orderId])}`;
    if (!lt) lt = liveToast(st === "FAILED" ? "err" : "ok", head, body);
    else lt.update(st === "FAILED" ? "err" : "ok", head, body);
    lt.done(st === "CONFIRMED" || st === "FAILED" ? 6000 : 30_000);
  });
  window.setTimeout(off, 6 * 60 * 60_000); // ordens limite podem ficar horas no book
}

/** Cancela uma ordem ou todas as ordens abertas de um asset. */
export async function cancelOrders(target: { orderId?: string; assetId?: string }, label = "Ordens") {
  const key = `cancel:${target.orderId ?? target.assetId}`;
  if (busy()[key]) return;
  mark(key, true);
  try {
    const r = await api.cancel(target);
    toast("info", `${label} canceladas`, `${r.canceled?.length ?? 0} ordem(ns) · ${Math.round(r.ms)} ms`);
  } catch (e) {
    toast("err", "Cancelamento falhou", String((e as Error).message), 8000);
  } finally {
    mark(key, false);
  }
}

/** Pede confirmação no modal e cancela uma ordem aberta. */
export async function confirmCancelOrder(o: {
  id: string;
  side: string;
  price: number;
  size: number;
  matched: number;
  remaining: number;
  outcome: string;
  market?: string;
}) {
  const ok = await ask({
    title: "Cancelar ordem",
    subtitle: [o.outcome, o.market].filter(Boolean).join(" · "),
    kind: "danger",
    cancel: "Manter ordem",
    view: () => ({
      hero: { label: "No book agora", value: `$${fUsd(o.remaining * o.price)}`, note: `${fUsd(o.remaining)} shares ainda não executadas` },
      rows: [
        { k: "Lado", v: o.side === "BUY" ? "Compra" : "Venda" },
        { k: "Preço", v: fPrice(o.price) },
        { k: "Executado", v: o.matched > 0 ? `${fUsd(o.matched)} de ${fUsd(o.size)} sh (${Math.round((o.matched / o.size) * 100)}%)` : "nada ainda" },
      ],
      warn: o.matched > 0 ? "O que já foi executado continua na sua posição; só o restante sai do book." : undefined,
      confirm: "Cancelar ordem",
    }),
  });
  if (ok) cancelOrders({ orderId: o.id }, "Ordem");
}

// ---------- cashout ----------
export type SaleQuote = {
  shares: number; // shares que serão vendidas
  filled: number; // shares que o book atual absorve
  usd: number; // USD estimados a receber
  avg: number | null; // preço médio estimado
  worst: number | null; // pior nível do book necessário
  bid: number | null;
  limitPrice: number; // preço mínimo aceito na ordem (pior nível − slippage)
};

/** Cotação de venda de `shares` no book ao vivo (não envia nada). Com `track`, reage a cada mudança do book. */
const CASHOUT_ROOM = 0.2; // pedido do Bruno: vende até 20% abaixo do preço mostrado na tela (melhor bid)
export function quoteSale(assetId: string, shares: number, tick = 0.01, track = false): SaleQuote | null {
  const book = track ? useBook(assetId) : untrack(() => useBook(assetId));
  if (!book.ready || !(shares > 0)) return null;
  const bid = bestBid(book);
  if (bid == null) return null;
  const s = simulateSell(book, shares);
  const filled = shares - s.unfilled;
  const worst = s.worst ?? bid;
  const decimals = Math.max(0, Math.round(-Math.log10(tick)));
  // Cashout vende no preço que houver, até 20% abaixo do preço mostrado (melhor bid).
  // A folga cobre o atraso de matching dos mercados de esporte (o book anda nesses segundos).
  const limitPrice = Number(Math.max(tick, Math.floor((bid * (1 - CASHOUT_ROOM)) / tick + 1e-9) * tick).toFixed(decimals));
  return { shares, filled, usd: s.usd, avg: filled > 0 ? s.usd / filled : null, worst, bid, limitPrice };
}

// ---------- progresso do cashout (mostrado ao lado do botão) ----------
export type CashoutPhase = "checking" | "confirm" | "selling" | "settling" | "done" | "partial" | "error";
export type CashoutProgress = {
  phase: CashoutPhase;
  total: number;
  sold: number;
  usd: number;
  msg?: string;
  wallet?: number; // saldo real do token na CLOB, consultado ao vivo durante o cashout
  chain?: string; // status na rede das ordens de venda (casada → minerada → confirmada)
  log?: string[]; // passo a passo com horário (tooltip)
};
/** chave do botão (sellEntry:<id> / sell:<asset>) → progresso. */
export const [cashouts, setCashouts] = createSignal<Record<string, CashoutProgress>>({});
const clearTimers = new Map<string, number>();
function progress(key: string, p: CashoutProgress | null, clearAfterMs = 0) {
  clearTimeout(clearTimers.get(key));
  setCashouts((c) => {
    const n = { ...c };
    if (p) n[key] = p;
    else delete n[key];
    return n;
  });
  if (p && clearAfterMs) clearTimers.set(key, window.setTimeout(() => progress(key, null), clearAfterMs));
}
/** Um cashout por token por vez: todas as linhas do mesmo lado ficam travadas enquanto um roda. */
const sellingAsset = (assetId: string) => !!busy()[`asset:${assetId}`];
export const cashoutLocked = (key: string, assetId: string) => {
  const p = cashouts()[key];
  return sellingAsset(assetId) || (!!p && (p.phase === "checking" || p.phase === "confirm" || p.phase === "selling" || p.phase === "settling"));
};

// ---------- vendas com dono (cashout de uma linha) ----------
// Guarda quantas shares cada linha já vendeu pelo botão dela; a mesa tira a linha certa (ver openEntries).
const CLAIMS_LS = "pd:cashoutClaims";
let savedClaims: Record<string, number> = {};
try {
  savedClaims = JSON.parse(localStorage.getItem(CLAIMS_LS) ?? "{}");
} catch {}
export const [claims, setClaims] = createSignal<Record<string, number>>(savedClaims);
function addClaim(entryId: string, shares: number) {
  setClaims((c) => {
    const n = { ...c, [entryId]: (c[entryId] ?? 0) + shares };
    const keys = Object.keys(n);
    if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete n[k];
    localStorage.setItem(CLAIMS_LS, JSON.stringify(n));
    return n;
  });
}

const withTimeout = <T,>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("tempo esgotado")), ms))]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_ROUNDS = 8; // FAK que executou só parte: tenta o resto mais algumas vezes, nunca abaixo do preço confirmado

/**
 * Cashout com cotação ao vivo no modal: vende `shares` a mercado com preço mínimo (pior nível − slippage).
 * O preço mínimo é o da cotação no instante do clique em confirmar, igual ao que está na tela.
 * Se o book só absorver parte, tenta o restante seguindo o book (cotação nova a cada tentativa) e mostra vendido / falta ao lado do botão.
 */
async function sellWithQuote(o: {
  key: string;
  assetId: string;
  outcome: string;
  market?: string;
  shares: number; // shares pedidas (posição ou entrada); limitadas ao saldo real antes do modal
  cost: number; // custo dessas shares pedidas, para o P/L
  label?: string; // "A entrada" / "A posição", para o aviso de ajuste
  tick: number;
  entryId?: string; // cashout de uma linha: a venda fica marcada nela
}) {
  if (cashoutLocked(o.key, o.assetId)) return;
  const lock = `asset:${o.assetId}`;
  mark(lock, true);
  progress(o.key, { phase: "checking", total: o.shares, sold: 0, usd: 0 });
  let sold = 0, usd = 0;
  try {
    // Saldo real do token (CLOB), não a lista de posições, que atualiza com atraso:
    // evita tentar vender de novo shares já vendidas num cashout anterior. Sem resposta em 2,5 s, segue (o servidor confere de novo).
    let real: number;
    try {
      real = await withTimeout(api.tokenBalance(o.assetId), 2_500);
    } catch {
      real = o.shares;
    }
    if (real < 0.01) {
      markSold(o.assetId);
      api.refreshAccount().catch(() => {});
      progress(o.key, { phase: "error", total: o.shares, sold: 0, usd: 0, msg: "Já vendida" }, 6_000);
      return toast(
        "err",
        "Nada a vender",
        real > 0
          ? `Essa posição já foi vendida. Sobrou ${real.toLocaleString("pt-PT", { maximumFractionDigits: 4 })} share, pequeno demais para vender.`
          : "Essa posição já foi vendida.",
      );
    }
    const want = o.shares;
    o = { ...o, shares: Math.min(want, real), cost: want > 0 ? o.cost * (Math.min(want, real) / want) : 0 };
    const note =
      o.shares < want - 1e-6 ? `${o.label ?? "A posição"} mostrava ${fUsd(want)} sh, mas a carteira tem ${fUsd(o.shares)}: vende só isso.` : undefined;
    progress(o.key, { phase: "confirm", total: o.shares, sold: 0, usd: 0 });

    const off = subscribe([o.assetId]); // garante book ao vivo mesmo fora da mesa (ex.: gaveta de posições)
    let q: SaleQuote | null = null;
    try {
      const ok = await ask({
        title: "Confirmar cashout",
        subtitle: [o.outcome, o.market].filter(Boolean).join(" · "),
        live: true,
        view: () => {
          q = quoteSale(o.assetId, o.shares, o.tick, true);
          if (!q)
            return {
              hero: { label: "Recebimento estimado", value: "—", note: "Aguardando o book…" },
              warn: "Sem compradores neste lado agora (book vazio ou carregando).",
              confirm: "Confirmar cashout",
              disabled: true,
            };
          const pl = q.usd - o.cost;
          const short = q.filled < o.shares - 1e-6;
          return {
            hero: { label: "Recebimento estimado", value: `$${fUsd(q.usd)}`, note: "Antes de taxas. O valor final depende da execução." },
            rows: [
              { k: "Shares a vender", v: fUsd(o.shares) },
              { k: "Preço médio estimado", v: fPrice(q.avg) },
              { k: "Pago por estas shares (com taxa)", v: `$${fUsd(o.cost)}` },
              { k: "P/L estimado", v: fSigned(pl), tone: pl >= 0 ? "pos" : "neg" },
              { k: "Pior nível usado", v: q.worst != null ? fCents(q.worst) : "—" },
              { k: "Preço mínimo aceito", v: fPrice(q.limitPrice), hint: "Vende no que houver: até 20% abaixo do preço mostrado (melhor bid agora)" },
              { k: "Tipo", v: fType() },
            ],
            warn:
              [note, short ? `O book só absorve ${fUsd(q.filled)} de ${fUsd(o.shares)} shares agora; o resto é tentado de novo no preço que houver.` : ""]
                .filter(Boolean)
                .join(" ") || undefined,
            confirm: `Confirmar cashout · $${fUsd(q.usd)}`,
          };
        },
      });
      if (!ok) return progress(o.key, null);
      q = quoteSale(o.assetId, o.shares, o.tick); // mesma cotação da tela no instante do clique
      if (!q) {
        progress(o.key, { phase: "error", total: o.shares, sold: 0, usd: 0, msg: "Sem compradores" }, 8_000);
        return toast("err", "Sem compradores para este lado agora", "Book indisponível ou sem bids");
      }
    } finally {
      off();
    }

    let limitPrice = q.limitPrice;
    const quoteAvg = q.avg;
    const t0 = performance.now();
    const T = () => `${((performance.now() - t0) / 1000).toFixed(1)}s`;

    // ---- acompanhamento ao vivo ----
    // 1) status de cada ordem na rede, pelo canal "user" da Polymarket (casada → minerada → confirmada / falhou);
    // 2) saldo real do token na CLOB a cada 500 ms (uma consulta por vez), até a venda aparecer na carteira.
    const steps: string[] = [`${T()} preço mínimo ${fCents(limitPrice)}`];
    const mine = new Map<string, number>(); // orderId → shares vendidas nela
    let wallet: number | undefined = real;
    let phase: CashoutPhase = "selling";
    const chainText = () => chainSummary([...mine.keys()]);
    const push = () => progress(o.key, { phase, total: o.shares, sold, usd, wallet, chain: chainText(), log: steps.slice(-12) });
    const offChain = onChainStatus((id, st) => {
      if (!mine.has(id)) return;
      steps.push(`${T()} ordem …${id.slice(-6)}: ${st}`);
      push();
    });
    const stopPoll = pollBalance(o.assetId, (w) => {
      if (wallet != null && Math.abs(w - wallet) < 1e-6) return;
      steps.push(`${T()} carteira ${fUsd(w)} sh`);
      wallet = w;
      push();
    });

    const freshWallet = async () => {
      try {
        const w = await withTimeout(api.tokenBalance(o.assetId), 2_000);
        if (wallet == null || Math.abs(w - wallet) > 1e-6) steps.push(`${T()} carteira ${fUsd(w)} sh`);
        wallet = w;
        push();
        return w;
      } catch {
        return wallet;
      }
    };

    let lastErr: string | undefined;
    let stoppedBy: string | undefined = "limite de tentativas";
    let last: Awaited<ReturnType<typeof api.order>> | undefined;
    try {
      for (let round = 0; round < (prefs.orderType === "FOK" ? 1 : MAX_ROUNDS); round++) {
        const left = Math.floor((o.shares - sold) * 100 + 1e-9) / 100;
        if (left < 0.01) break;
        if (round > 0) {
          await sleep(250);
          // Segue o book: cada nova tentativa usa o preço que houver agora (com a mesma folga).
          const nq = quoteSale(o.assetId, left, o.tick);
          if (nq) limitPrice = nq.limitPrice;
          if (!nq) {
            steps.push(`${T()} sem comprador no book: para`);
            stoppedBy = "sem comprador no book";
            break;
          }
        }
        steps.push(`${T()} enviando venda de ${fUsd(left)} sh`);
        push();
        const before = sold;
        const r = await api.order({ clientId: uid(), assetId: o.assetId, side: "SELL", shares: left, limitPrice, orderType: prefs.orderType });
        last = r;
        let f = r.ok ? (r.filledShares ?? 0) : 0;
        let spent = r.ok ? (r.spent ?? 0) : 0;
        if (r.ok) steps.push(`${T()} resposta: ${fUsd(f)} sh por $${fUsd(spent)} (${r.status ?? ""}, servidor ${Math.round(r.ms)} ms)`);
        else steps.push(`${T()} recusada: ${r.error ?? r.code}`);
        if (r.ok && r.orderId) mine.set(r.orderId, f);

        // A carteira é a verdade. Ordem "delayed" (atraso dos mercados de esporte) volta com 0 e casa segundos depois;
        // "saldo insuficiente" costuma ser justamente uma venda anterior que já casou. Antes de concluir
        // "nada vendido" ou mandar outra ordem, espera a carteira (até 8 s) e conta o que saiu dela.
        if (f <= 0) {
          const until = performance.now() + 8_000;
          let w = await freshWallet();
          while ((w == null || real - w <= before + 0.01) && performance.now() < until) {
            await sleep(400);
            w = await freshWallet();
          }
          const byWallet = w != null ? Math.min(o.shares, real - w) - before : 0;
          if (byWallet >= 0.01) {
            f = byWallet;
            spent = byWallet * (quoteAvg ?? limitPrice); // estimativa; o valor exato aparece no histórico
            steps.push(`${T()} carteira confirma venda de ${fUsd(f)} sh`);
            if (r.ok && r.orderId) mine.set(r.orderId, f);
          }
        }
        if (f <= 0) {
          if (!r.ok) {
            lastErr = r.error ?? r.code;
            break;
          }
          // Nada casou e a carteira não mudou (o book andou durante o envio): tenta de novo no preço atual.
          stoppedBy = "o book não absorveu";
          continue;
        }
        lastErr = undefined;
        sold += f;
        usd += spent;
        if (o.entryId) addClaim(o.entryId, f);
        push();
        if (!r.ok) break; // a venda veio pela carteira depois de um erro: não insiste
      }

      // ---- liquidação: espera a rede confirmar e a carteira refletir (até 25 s), mostrando cada passo ----
      if (sold > 0) {
        phase = "settling";
        push();
        const expect = real - sold;
        const until = performance.now() + 25_000;
        for (;;) {
          const st = [...mine.keys()].map((id) => chainStatus(id));
          const failed = st.some((x) => x === "FAILED");
          const settled = st.every((x) => x === "CONFIRMED" || x === "MINED");
          const inWallet = wallet != null && wallet <= expect + 0.01;
          if (failed || (inWallet && settled) || performance.now() > until) break;
          // Sem eventos do canal "user", a carteira já basta.
          if (inWallet && performance.now() - t0 > 6_000) break;
          await sleep(250);
        }
        for (const [id, f] of mine) {
          if (chainStatus(id) !== "FAILED") continue;
          // Falhou na rede: as shares voltam para a carteira e para a linha.
          sold -= f;
          usd = Math.max(0, usd - f * limitPrice);
          if (o.entryId) addClaim(o.entryId, -f);
          steps.push(`${T()} ordem …${id.slice(-6)} FALHOU na rede: ${fUsd(f)} sh voltam`);
          lastErr = "Venda falhou na rede (as shares continuam na carteira)";
        }
      }
    } finally {
      stopPoll();
      offChain();
    }

    // Conferência final pela carteira: o que saiu dela além do contado (ex.: ordem atrasada que casou depois) entra como vendido.
    if (wallet != null) {
      const extra = Math.min(o.shares, real - wallet) - sold;
      if (extra >= 0.01) {
        sold += extra;
        usd += extra * (quoteAvg ?? limitPrice);
        if (o.entryId) addClaim(o.entryId, extra);
        lastErr = undefined;
        steps.push(`${T()} carteira mostra mais ${fUsd(extra)} sh vendidas`);
      }
    }
    const total = Math.round(performance.now() - t0);
    const left = Math.max(0, o.shares - sold);
    steps.push(`${T()} fim: vendido ${fUsd(sold)} de ${fUsd(o.shares)} sh`);
    const fin = (ph: CashoutPhase, msg?: string, ms = 0) => {
      phase = ph;
      progress(o.key, { phase, total: o.shares, sold, usd, wallet, chain: chainText(), log: steps.slice(-12), msg }, ms);
    };
    if (sold > 0) {
      const avg = usd / sold;
      const kind = left < 0.01 ? "ok" : "info";
      const head = left < 0.01 ? `Cashout ${o.outcome}: ${fUsd(sold)} sh @ ${fOdd(avg)}` : `Cashout ${o.outcome}: vendeu ${fUsd(sold)} de ${fUsd(o.shares)} sh`;
      const body = () =>
        `$${fUsd(usd)} recebidos${left >= 0.01 ? ` · faltam ${fUsd(left)} sh${lastErr ? ` (${lastErr})` : stoppedBy ? ` (${stoppedBy})` : ""}` : ""}${chainText() ? ` · ${chainText()}` : ""} · ${total} ms`;
      // O aviso continua acompanhando a rede até "confirmada" (ou falha), mesmo depois que a linha sai da mesa.
      const lt = liveToast(kind, head, body());
      const ids = [...mine.keys()];
      const settled = () => ids.every((id) => chainStatus(id) === "CONFIRMED" || chainStatus(id) === "FAILED");
      if (settled()) lt.done(left < 0.01 ? 6000 : 10000);
      else {
        const offLate = onChainStatus((id) => {
          if (!mine.has(id)) return;
          const failed = chainStatus(id) === "FAILED";
          if (failed) toast("err", `Cashout ${o.outcome}: ordem falhou na rede`, "As shares dessa ordem continuam na carteira. Confira a posição.", 15000);
          lt.update(failed ? "err" : kind, head, body());
          if (cashouts()[o.key]) progress(o.key, { ...cashouts()[o.key], chain: chainText() }, 8_000);
          if (settled()) {
            offLate();
            lt.done(6000);
          }
        });
        window.setTimeout(() => (offLate(), lt.done(4000)), 60_000);
      }
      fin(left < 0.01 ? "done" : "partial", undefined, left < 0.01 ? 8_000 : 30_000);
      // Vendeu tudo o que havia: tira as entradas desse lado da mesa sem esperar a lista de posições.
      if (o.shares >= real - 0.01 && left < 0.01) markSold(o.assetId);
    } else if (lastErr) {
      toast("err", `Cashout ${o.outcome} falhou`, `${lastErr} · ${total} ms`, 10000);
      fin("error", "Falhou", 15_000);
    } else {
      toast("info", `Cashout ${o.outcome}: nada executado`, `${last?.status ?? ""} O book não absorveu a venda em ${MAX_ROUNDS} tentativas · ${total} ms`, 8000);
      fin("error", "Nada vendido", 12_000);
    }
  } catch (err) {
    toast("err", "Cashout falhou", String((err as Error).message), 9000);
    progress(o.key, { phase: sold > 0 ? "partial" : "error", total: o.shares, sold, usd, msg: "Falhou" }, 15_000);
  } finally {
    mark(lock, false);
  }
}

/** Cashout da posição inteira (gaveta de posições). */
export function cashout(p: DeskPosition, tick = 0.01) {
  return sellWithQuote({ key: `sell:${p.assetId}`, assetId: p.assetId, outcome: p.outcome, market: p.title, shares: p.size, cost: p.cost, tick });
}

/** Cashout de uma entrada: vende min(shares da entrada, saldo real do token). */
export function cashoutEntry(
  e: { id: string; assetId: string; outcome: string; shares: number; cost: number; fee?: number },
  _held: number, // lista de posições (pode estar atrasada); o limite real vem do saldo na CLOB
  tick = 0.01,
  market?: string,
) {
  return sellWithQuote({
    key: `sellEntry:${e.id}`,
    assetId: e.assetId,
    outcome: e.outcome,
    market,
    shares: e.shares,
    cost: e.cost + (e.fee ?? 0), // P/L do modal sobre o que foi debitado (aposta + taxa)
    label: "A entrada",
    tick,
    entryId: e.id,
  });
}
