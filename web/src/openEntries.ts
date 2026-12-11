import type { DeskEntry } from "./api";

/**
 * Entradas ainda em carteira. Cada compra é uma linha.
 * - Venda feita pelo botão Cashout de uma linha: `claims[id]` diz quantas shares saíram DAQUELA linha
 *   (antes, a venda era descontada da compra mais antiga e a linha clicada continuava na mesa, parecendo que nada tinha acontecido).
 * - Vendas sem dono (feitas fora da mesa, ou antes desta versão) consomem as compras mais antigas primeiro (FIFO).
 * - `soldAt` (carteira zerada por um cashout feito aqui) esconde na hora, antes de a venda aparecer no histórico.
 */
export function openEntries(raw: DeskEntry[], soldAt: Record<string, number> = {}, claims: Record<string, number> = {}): DeskEntry[] {
  const all = groupByOrder(raw);
  const byAsset = new Map<string, DeskEntry[]>();
  for (const e of all) {
    const l = byAsset.get(e.assetId);
    l ? l.push(e) : byAsset.set(e.assetId, [e]);
  }
  const left = new Map<DeskEntry, number>();
  for (const [assetId, evs] of byAsset) {
    // Compras antes de vendas no mesmo instante; venda sem compra anterior (relógios diferentes) fica "devendo" e consome a próxima.
    evs.sort((a, b) => a.time - b.time || (a.side === b.side ? 0 : a.side === "BUY" ? -1 : 1));
    // Shares vendidas com dono: saem da linha certa e deixam de contar no FIFO (as vendas mais recentes são as do Cashout).
    let claimed = 0;
    for (const e of evs) if (e.side === "BUY" && claims[e.id]) claimed += Math.min(claims[e.id], e.shares);
    const sellLeft = new Map<DeskEntry, number>();
    for (let i = evs.length - 1; i >= 0; i--) {
      const e = evs[i];
      if (e.side !== "SELL") continue;
      const take = Math.min(claimed, e.shares);
      claimed -= take;
      sellLeft.set(e, e.shares - take);
    }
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
        const own = Math.max(0, e.shares - (claims[e.id] ?? 0));
        left.set(e, sold && (e.lastTime ?? e.time) <= sold ? 0 : own);
        if (left.get(e)! > 1e-9) queue.push(e);
      } else debt += sellLeft.get(e) ?? e.shares;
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

/**
 * Uma ordem = uma linha: fills parciais da mesma ordem (ex.: limite de $10 executada em $5,80 + $4,20 por traders diferentes)
 * somam shares, custo e taxa; o preço vira o médio. Ordens diferentes continuam em linhas separadas.
 */
export function groupByOrder(all: DeskEntry[]): DeskEntry[] {
  const groups = new Map<string, DeskEntry[]>();
  for (const e of all) {
    if (e.side !== "BUY" || !e.orderId) continue;
    const k = `${e.assetId}|${e.orderId}`;
    const g = groups.get(k);
    g ? g.push(e) : groups.set(k, [e]);
  }
  const done = new Set<string>();
  const out: DeskEntry[] = [];
  for (const e of all) {
    if (e.side !== "BUY" || !e.orderId) {
      out.push(e);
      continue;
    }
    const k = `${e.assetId}|${e.orderId}`;
    if (done.has(k)) continue;
    done.add(k);
    const g = groups.get(k)!;
    if (g.length === 1) {
      out.push(e);
      continue;
    }
    let shares = 0, cost = 0, fee = 0, hasFee = false, time = Infinity, last = 0;
    for (const x of g) {
      shares += x.shares;
      cost += x.cost;
      if (x.fee != null) (fee += x.fee), (hasFee = true);
      time = Math.min(time, x.time);
      last = Math.max(last, x.time);
    }
    out.push({ ...e, id: `ord:${e.orderId}`, shares, cost, fee: hasFee ? fee : undefined, price: shares > 0 ? cost / shares : e.price, time, lastTime: last, fills: g.length });
  }
  return out;
}

/** Posição fixa de cada linha: a primeira vez que aparece define o lugar e ele não muda mais (novas entram embaixo). */
export class StableOrder {
  private rank = new Map<string, number>();
  private next = 0;
  /** `time` só desempata as que chegam juntas (ex.: a primeira carga): mais antigas em cima. */
  sort<T>(items: T[], id: (x: T) => string, time: (x: T) => number): T[] {
    const fresh = items.filter((x) => !this.rank.has(id(x)));
    fresh.sort((a, b) => time(a) - time(b) || (id(a) < id(b) ? -1 : id(a) > id(b) ? 1 : 0));
    for (const x of fresh) this.rank.set(id(x), this.next++);
    return [...items].sort((a, b) => this.rank.get(id(a))! - this.rank.get(id(b))!);
  }
}
