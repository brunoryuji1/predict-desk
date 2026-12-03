import type { DeskEntry } from "./api";

/**
 * Entradas ainda em carteira. Cada compra é uma linha; as vendas do mesmo lado consomem as compras mais antigas
 * primeiro (FIFO), então um cashout parcial reduz shares/custo da linha e um total a tira da mesa.
 * `soldAt` (cashout total feito aqui) esconde na hora, antes de a venda aparecer no histórico.
 */
export function openEntries(all: DeskEntry[], soldAt: Record<string, number> = {}): DeskEntry[] {
  const byAsset = new Map<string, DeskEntry[]>();
  for (const e of all) {
    const l = byAsset.get(e.assetId);
    l ? l.push(e) : byAsset.set(e.assetId, [e]);
  }
  const left = new Map<DeskEntry, number>();
  for (const [assetId, evs] of byAsset) {
    // Compras antes de vendas no mesmo instante; venda sem compra anterior (relógios diferentes) fica "devendo" e consome a próxima.
    evs.sort((a, b) => a.time - b.time || (a.side === b.side ? 0 : a.side === "BUY" ? -1 : 1));
    const queue: DeskEntry[] = [];
    let debt = 0;
    const consume = () => {
      while (debt > 1e-9 && queue.length) {
        const b = queue[0];
        const take = Math.min(debt, left.get(b)!);
        left.set(b, left.get(b)! - take);
        debt -= take;
        if (left.get(b)! <= 1e-9) queue.shift();
      }
    };
    for (const e of evs) {
      if (e.side === "BUY") {
        const sold = soldAt[assetId];
        left.set(e, sold && e.time <= sold ? 0 : e.shares);
        if (left.get(e)! > 1e-9) queue.push(e);
      } else debt += e.shares;
      consume();
    }
  }
  const out: DeskEntry[] = [];
  for (const e of all) {
    if (e.side !== "BUY") continue;
    const sh = left.get(e) ?? 0;
    if (sh < 0.01) continue; // vendida (sobra de arredondamento não conta)
    out.push(sh >= e.shares - 1e-6 ? e : { ...e, shares: sh, cost: e.cost * (sh / e.shares), fee: e.fee != null ? e.fee * (sh / e.shares) : undefined });
  }
  return out;
}
