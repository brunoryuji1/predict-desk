// Ações de trade com feedback imediato (latência medida ponta a ponta).
// Confirmações usam o modal da mesa (components/Confirm), nunca o confirm() do navegador.
import { api, type DeskPosition } from "./api";
import { bestAsk, bestBid, simulateBuy, simulateSell, subscribe, useBook } from "./marketWs";
import { prefs, toast, uid } from "./state";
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

function report(label: string, r: Awaited<ReturnType<typeof api.order>>, t0: number) {
  const total = Math.round(performance.now() - t0);
  if (r.ok && (r.filledShares ?? 0) > 0) {
    toast(
      "ok",
      `${label}: ${fUsd(r.filledShares!)} sh @ ${r.avgPrice ? fOdd(r.avgPrice) : "—"}`,
      `$${fUsd(r.spent ?? 0)} · ${r.status} · ${total} ms (servidor ${Math.round(r.ms)} ms)`,
    );
  } else if (r.ok) {
    toast("info", `${label}: nada executado`, `${r.status} · ${total} ms`);
  } else {
    toast("err", `${label} falhou`, `${r.error ?? r.code} · ${total} ms`, 8000);
  }
}

/** Compra `stake` USD aceitando até `limit` (ou melhor ask + slippage). */
export async function buy(assetId: string, outcome: string, tick: number, stake: number, limit?: number) {
  const book = untrack(() => useBook(assetId));
  const best = bestAsk(book);
  const limitPrice = limit ?? (best != null ? Math.min(0.999, best + prefs.slippageTicks * tick) : null);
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
  mark(key, true);
  const t0 = performance.now();
  try {
    const r = await api.order({ clientId: uid(), assetId, side: "BUY", amount: stake, limitPrice, orderType: prefs.orderType });
    report(`Compra ${outcome}`, r, t0);
  } catch (e) {
    toast("err", "Compra falhou", String((e as Error).message));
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
  mark(key, true);
  const t0 = performance.now();
  try {
    const r = await api.order({ clientId: uid(), assetId, side: "BUY", amount: stake, limitPrice: price, orderType: "LIMIT" });
    const total = Math.round(performance.now() - t0);
    if (r.ok) {
      toast(
        "ok",
        `Limite ${outcome}: ${fUsd(r.limitShares ?? 0)} sh @ ${fOdd(r.limitPrice ?? price)}`,
        `${r.status} · ${total} ms (servidor ${Math.round(r.ms)} ms)`,
      );
    } else toast("err", `Limite ${outcome} falhou`, `${r.error ?? r.code} · ${total} ms`, 8000);
  } catch (e) {
    toast("err", "Limite falhou", String((e as Error).message));
  } finally {
    mark(key, false);
  }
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
export function quoteSale(assetId: string, shares: number, tick = 0.01, track = false): SaleQuote | null {
  const book = track ? useBook(assetId) : untrack(() => useBook(assetId));
  if (!book.ready || !(shares > 0)) return null;
  const bid = bestBid(book);
  if (bid == null) return null;
  const s = simulateSell(book, shares);
  const filled = shares - s.unfilled;
  const worst = s.worst ?? bid;
  const decimals = Math.max(0, Math.round(-Math.log10(tick)));
  const limitPrice = Number(Math.max(tick, worst - prefs.slippageTicks * tick).toFixed(decimals));
  return { shares, filled, usd: s.usd, avg: filled > 0 ? s.usd / filled : null, worst, bid, limitPrice };
}

/**
 * Cashout com cotação ao vivo no modal: vende `shares` a mercado com preço mínimo (pior nível − slippage).
 * O preço enviado é o da cotação no instante do clique em confirmar, igual ao que está na tela.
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
}) {
  if (busy()[o.key] || busy()[`sell:${o.assetId}`]) return;
  // Saldo real do token (CLOB), não a lista de posições, que atualiza com atraso:
  // evita tentar vender de novo shares já vendidas num cashout anterior.
  mark(o.key, true);
  let real: number;
  try {
    real = await api.tokenBalance(o.assetId);
  } catch {
    real = o.shares; // sem resposta: segue com o pedido; o servidor confere de novo no envio
  } finally {
    mark(o.key, false);
  }
  if (real < 0.01) {
    markSold(o.assetId);
    api.refreshAccount().catch(() => {});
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
  if (busy()[o.key] || busy()[`sell:${o.assetId}`]) return;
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
            { k: "Preço mínimo aceito", v: fPrice(q.limitPrice), hint: `Pior nível − ${prefs.slippageTicks} tick(s) de slippage` },
            { k: "Tipo", v: fType() },
          ],
          warn: [note, short ? `O book só absorve ${fUsd(q.filled)} de ${fUsd(o.shares)} shares agora.` : ""].filter(Boolean).join(" ") || undefined,
          confirm: `Confirmar cashout · $${fUsd(q.usd)}`,
        };
      },
    });
    if (!ok) return;
    q = quoteSale(o.assetId, o.shares, o.tick); // mesma cotação da tela no instante do clique
    if (!q) return toast("err", "Sem compradores para este lado agora", "Book indisponível ou sem bids");
  } finally {
    off();
  }
  mark(o.key, true);
  const t0 = performance.now();
  try {
    const r = await api.order({ clientId: uid(), assetId: o.assetId, side: "SELL", shares: o.shares, limitPrice: q.limitPrice, orderType: prefs.orderType });
    report(`Cashout ${o.outcome}`, r, t0);
    // Vendeu tudo o que havia: tira as entradas desse lado da mesa sem esperar a lista de posições.
    if (r.ok && o.shares >= real - 0.01 && (r.filledShares ?? 0) >= o.shares - 0.01) markSold(o.assetId);
  } catch (err) {
    toast("err", "Cashout falhou", String((err as Error).message));
  } finally {
    mark(o.key, false);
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
  });
}
