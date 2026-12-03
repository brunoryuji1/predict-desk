// Ações de trade com feedback imediato (latência medida ponta a ponta).
import { api, type DeskPosition } from "./api";
import { bestAsk, bestBid, simulateBuy, simulateSell, useBook } from "./marketWs";
import { prefs, toast, uid } from "./state";
import { fCents, fOdd, fUsd } from "./format";
import { untrack } from "solid-js";
import { createSignal } from "solid-js";

export const [busy, setBusy] = createSignal<Record<string, boolean>>({});
const mark = (k: string, v: boolean) => setBusy((b) => ({ ...b, [k]: v }));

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
    const sim = simulateBuy(book, stake);
    if (!confirm(`Comprar $${fUsd(stake)} em ${outcome} até ${fCents(limitPrice)} (odd mín. ${fOdd(limitPrice)})?\nMédia estimada: ${sim.avg ? fOdd(sim.avg) : "—"}`))
      return;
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

/** Cashout: vende a posição inteira no melhor bid (menos slippage). */
export async function cashout(p: DeskPosition, tick = 0.01) {
  const book = untrack(() => useBook(p.assetId));
  const bid = bestBid(book) ?? p.currentPrice;
  if (!bid || bid <= 0) return toast("err", "Sem compradores para este lado agora");
  const limitPrice = Math.max(tick, bid - prefs.slippageTicks * tick);
  const key = `sell:${p.assetId}`;
  if (busy()[key]) return;
  mark(key, true);
  const t0 = performance.now();
  try {
    const r = await api.order({ clientId: uid(), assetId: p.assetId, side: "SELL", shares: p.size, limitPrice, orderType: prefs.orderType });
    report(`Cashout ${p.outcome}`, r, t0);
  } catch (e) {
    toast("err", "Cashout falhou", String((e as Error).message));
  } finally {
    mark(key, false);
  }
}

/** Ordem limite de compra no preço `price` (fica no book; post-only: rejeitada se cruzaria o spread). */
export async function placeLimit(assetId: string, outcome: string, price: number, stake: number) {
  if (!(stake > 0)) return toast("err", "Defina o stake");
  if (!(price > 0 && price < 1)) return toast("err", "Preço inválido");
  if (prefs.confirmBigOrders > 0 && stake >= prefs.confirmBigOrders) {
    if (!confirm(`Ordem limite: $${fUsd(stake)} em ${outcome} a ${fCents(price)} (odd ${fOdd(price)})?`)) return;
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

// ---------- cashout por entrada ----------
export type SaleQuote = {
  shares: number; // shares que serão vendidas
  filled: number; // shares que o book atual absorve
  usd: number; // USD estimados a receber
  avg: number | null; // preço médio estimado
  worst: number | null; // pior nível do book necessário
  bid: number | null;
  limitPrice: number; // preço mínimo aceito na ordem (pior nível − slippage)
};

/** Cotação de venda de `shares` no book ao vivo (não envia nada). */
export function quoteSale(assetId: string, shares: number, tick = 0.01): SaleQuote | null {
  const book = untrack(() => useBook(assetId));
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
 * Cashout de uma entrada: vende min(shares da entrada, shares em carteira) a mercado com preço mínimo,
 * depois de mostrar a cotação e pedir confirmação.
 */
export async function cashoutEntry(
  e: { id: string; assetId: string; outcome: string; shares: number; cost: number },
  held: number,
  tick = 0.01,
) {
  const key = `sellEntry:${e.id}`;
  if (busy()[key] || busy()[`sell:${e.assetId}`]) return;
  // Mesmo arredondamento do cashout de posição: shares cruas, o servidor/SDK ajusta a precisão.
  const shares = Math.min(e.shares, held);
  if (!(shares > 0)) return toast("err", "Nada a vender", "Não há shares deste lado em carteira");
  const q = quoteSale(e.assetId, shares, tick);
  if (!q) return toast("err", "Sem compradores para este lado agora", "Book indisponível ou sem bids");
  const capped = shares < e.shares - 1e-6;
  const costPart = e.cost * (shares / e.shares);
  const pl = q.usd - costPart;
  const lines = [
    `Cashout ${e.outcome}: vender ${fUsd(shares)} shares${capped ? ` (a entrada tinha ${fUsd(e.shares)}; só ${fUsd(held)} em carteira)` : ""}`,
    `Preço médio estimado: ${q.avg ? `${fCents(q.avg)} (odd ${fOdd(q.avg)})` : "—"}`,
    `A receber (estimado): $${fUsd(q.usd)}${q.filled < shares - 1e-6 ? ` · o book só absorve ${fUsd(q.filled)} sh agora` : ""}`,
    `P/L desta parte: ${pl >= 0 ? "+" : "−"}$${fUsd(Math.abs(pl))}`,
    `Pior nível usado: ${q.worst != null ? fCents(q.worst) : "—"} · preço mínimo aceito: ${fCents(q.limitPrice)} (odd ${fOdd(q.limitPrice)})`,
    `Ordem ${prefs.orderType === "FOK" ? "FOK (tudo ou nada)" : "FAK (executa o que der)"}. Confirmar?`,
  ];
  if (!confirm(lines.join("\n"))) return;
  mark(key, true);
  const t0 = performance.now();
  try {
    const r = await api.order({ clientId: uid(), assetId: e.assetId, side: "SELL", shares, limitPrice: q.limitPrice, orderType: prefs.orderType });
    report(`Cashout ${e.outcome}`, r, t0);
  } catch (err) {
    toast("err", "Cashout falhou", String((err as Error).message));
  } finally {
    mark(key, false);
  }
}
