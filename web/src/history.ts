// Histórico agregado por dia (dia civil de Lisboa, pela data da compra).
// Para cada posição comprada no dia:
//  - uma linha com as entradas que ficaram até o fim (resultado: aberta, ganhou, perdeu, resgatar);
//  - uma linha por cashout feito durante o jogo, com a odd e as shares vendidas e quanto voltou.
// Puro (sem Solid) para ser testável.
import type { History, HistoryTrade } from "./api";

export type Held = { size: number; value: number; redeemable: boolean };
export type HistStatus = "Aberta" | "Ganhou" | "Perdeu" | "Resgatar" | "Cashout";
export type HistRow = {
  key: string;
  assetId: string;
  conditionId: string;
  outcome: string;
  title: string;
  entries: number; // compras que compõem a linha
  first: number;
  shares: number; // a ganhar (ou shares vendidas, no cashout)
  stake: number; // shares × preço de compra (sem taxa)
  fee: number;
  odd: number; // odd média de compra = shares / aposta
  net: number; // custo mostrado = aposta − taxa (mesma regra das Entradas)
  ret: number; // quanto voltou (resgate / valor atual / venda)
  pnl: number; // ret − (aposta + taxa)
  status: HistStatus;
  /** Só no cashout: odd da venda (1 / preço), quando foi e o recebido. */
  sellOdd?: number;
  sellTime?: number;
};
export type HistDay = { day: string; time: number; rows: HistRow[]; entries: number; net: number; win: number; pnl: number };

const lisDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit" });
const norm = (s: string) => s.trim().toLowerCase();
const EPS = 1e-6;

type Lot = { t: HistoryTrade; left: number }; // compra e quanto dela ainda não foi vendido
type Piece = { lot: Lot; shares: number; sell: HistoryTrade; sellIdx: number };

/**
 * Casa cada venda com a(s) compra(s) que ela fechou. O Cashout da mesa vende UMA entrada por vez,
 * então primeiro procura uma compra anterior com as mesmas shares (a mais recente); senão consome as mais antigas (FIFO).
 */
export function matchSells(trades: HistoryTrade[]): { lots: Map<string, Lot[]>; pieces: Piece[] } {
  const lots = new Map<string, Lot[]>();
  const sorted = trades.map((t, i) => ({ t, i })).sort((a, b) => a.t.time - b.t.time || (a.t.side === b.t.side ? a.i - b.i : a.t.side === "BUY" ? -1 : 1));
  const pieces: Piece[] = [];
  sorted.forEach(({ t }, sellIdx) => {
    let list = lots.get(t.assetId);
    if (!list) lots.set(t.assetId, (list = []));
    if (t.side === "BUY") {
      list.push({ t, left: t.shares });
      return;
    }
    let need = t.shares;
    const tol = Math.max(0.02, t.shares * 0.01);
    const same = [...list].reverse().find((l) => l.left > EPS && Math.abs(l.left - need) <= tol);
    if (same) {
      const take = Math.min(same.left, need);
      same.left -= take;
      pieces.push({ lot: same, shares: take, sell: t, sellIdx });
      return;
    }
    for (const l of list) {
      if (need <= EPS) break;
      if (l.left <= EPS) continue;
      const take = Math.min(l.left, need);
      l.left -= take;
      need -= take;
      pieces.push({ lot: l, shares: take, sell: t, sellIdx });
    }
    // Sobra (venda de shares compradas antes do período): sem compra para casar, fica fora.
  });
  return { lots, pieces };
}

function emptyRow(key: string, t: HistoryTrade): HistRow {
  return { key, assetId: t.assetId, conditionId: t.conditionId, outcome: t.outcome, title: t.title, entries: 0, first: t.time, shares: 0, stake: 0, fee: 0, odd: 0, net: 0, ret: 0, pnl: 0, status: "Aberta" };
}
function addLot(r: HistRow, t: HistoryTrade, shares: number) {
  const f = t.shares > 0 ? shares / t.shares : 0;
  r.entries++;
  r.first = Math.min(r.first, t.time);
  r.shares += shares;
  r.stake += t.cost * f;
  r.fee += t.fee * f;
  if (!r.title && t.title) r.title = t.title;
}

export function aggregateHistory(h: History, held: Map<string, Held>): HistDay[] {
  const { lots, pieces } = matchSells(h.trades);

  // Resgate por posição: vai para o lado (outcome) resgatado; sem outcome, divide entre os lados do mercado pelas shares que ficaram.
  const keptByAsset = new Map<string, { conditionId: string; outcome: string; kept: number }>();
  for (const [assetId, list] of lots) {
    const t = list[0]?.t;
    if (!t) continue;
    keptByAsset.set(assetId, { conditionId: t.conditionId, outcome: t.outcome, kept: list.reduce((s, l) => s + Math.max(0, l.left), 0) });
  }
  const redeemUsd = new Map<string, number>();
  for (const r of h.redeems) {
    if (r.amount <= 0) continue;
    const side = [...keptByAsset].filter(([, a]) => a.conditionId === r.conditionId);
    const exact = r.outcome ? side.filter(([, a]) => norm(a.outcome) === norm(r.outcome)) : [];
    const targets = exact.length ? exact : side;
    const total = targets.reduce((s, [, a]) => s + a.kept, 0);
    for (const [id, a] of targets) redeemUsd.set(id, (redeemUsd.get(id) ?? 0) + (total > 0 ? (r.amount * a.kept) / total : r.amount / targets.length));
  }

  const status = (assetId: string): HistStatus => {
    const p = held.get(assetId);
    if (p && p.size > 0.0001) return p.redeemable ? (p.value > 0 ? "Resgatar" : "Perdeu") : "Aberta";
    return (redeemUsd.get(assetId) ?? 0) > 0.005 ? "Ganhou" : "Perdeu";
  };

  const rows = new Map<string, HistRow & { day: string }>();
  const buysByDay = new Map<string, Set<HistoryTrade>>(); // para contar cada compra uma vez só no total do dia

  // Entradas que ficaram até o fim.
  for (const [, list] of lots) {
    for (const l of list) {
      const day = lisDay.format(new Date(l.t.time));
      (buysByDay.get(day) ?? buysByDay.set(day, new Set()).get(day)!).add(l.t);
      if (l.left < 0.01) continue; // vendida inteira: aparece só no cashout
      const key = `${day}|${l.t.assetId}|hold`;
      let r = rows.get(key);
      if (!r) rows.set(key, (r = { ...emptyRow(key, l.t), day }));
      addLot(r, l.t, l.left);
    }
  }
  for (const r of rows.values()) {
    const kept = keptByAsset.get(r.assetId)?.kept ?? 0;
    const p = held.get(r.assetId);
    const back = (redeemUsd.get(r.assetId) ?? 0) + (p?.value ?? 0);
    // Rateio pelas shares deste dia; base = o maior entre o que ficou na janela e o que voltou/está em carteira (compras antigas não inflam o dia).
    const base = Math.max(kept, (redeemUsd.get(r.assetId) ?? 0) + (p?.size ?? 0));
    r.ret = base > 0 ? back * (r.shares / base) : 0;
    r.status = status(r.assetId);
  }

  // Cashouts durante o jogo: uma linha por venda (no dia da compra que ela fechou).
  for (const pc of pieces) {
    const day = lisDay.format(new Date(pc.lot.t.time));
    const key = `${day}|${pc.lot.t.assetId}|sell${pc.sellIdx}`;
    let r = rows.get(key);
    if (!r) {
      rows.set(key, (r = { ...emptyRow(key, pc.lot.t), day, status: "Cashout", sellOdd: pc.sell.price > 0 ? 1 / pc.sell.price : 0, sellTime: pc.sell.time }));
    }
    addLot(r, pc.lot.t, pc.shares);
    const perShare = pc.sell.shares > 0 ? Math.max(0, pc.sell.cost - pc.sell.fee) / pc.sell.shares : 0;
    r.ret += perShare * pc.shares;
  }

  const days = new Map<string, HistDay>();
  for (const r of rows.values()) {
    r.odd = r.stake > 0 ? r.shares / r.stake : 0;
    r.net = r.stake - r.fee;
    r.pnl = r.ret - (r.stake + r.fee);
    let d = days.get(r.day);
    if (!d) days.set(r.day, (d = { day: r.day, time: r.first, rows: [], entries: buysByDay.get(r.day)?.size ?? 0, net: 0, win: 0, pnl: 0 }));
    d.rows.push(r);
    d.time = Math.min(d.time, r.first);
    d.net += r.net;
    if (r.status !== "Cashout") d.win += r.shares;
    d.pnl += r.pnl;
  }
  const out = [...days.values()].sort((x, y) => (x.day < y.day ? 1 : -1));
  // Mesma posição junta: entradas que ficaram e, logo abaixo, os cashouts dela.
  for (const d of out) {
    const firstOf = new Map<string, number>();
    for (const r of d.rows) firstOf.set(r.assetId, Math.min(firstOf.get(r.assetId) ?? Infinity, r.first));
    d.rows.sort(
      (x, y) =>
        firstOf.get(x.assetId)! - firstOf.get(y.assetId)! ||
        (x.assetId < y.assetId ? -1 : x.assetId > y.assetId ? 1 : 0) ||
        (x.status === "Cashout" ? 1 : 0) - (y.status === "Cashout" ? 1 : 0) ||
        (x.sellTime ?? 0) - (y.sellTime ?? 0),
    );
  }
  return out;
}
