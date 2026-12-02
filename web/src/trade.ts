// Ações de trade com feedback imediato (latência medida ponta a ponta).
import { api, type DeskPosition } from "./api";
import { bestAsk, bestBid, simulateBuy, useBook } from "./marketWs";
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
