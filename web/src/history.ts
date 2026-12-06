// Histórico agregado por dia: uma linha por posição comprada naquele dia (dia civil de Lisboa),
// com quantidade de entradas, odd média, custo, a ganhar e resultado. Puro (sem Solid) para ser testável.
import type { History } from "./api";

export type Held = { size: number; value: number; redeemable: boolean };
export type HistStatus = "Aberta" | "Ganhou" | "Perdeu" | "Vendida" | "Resgatar";
export type HistRow = {
  key: string;
  assetId: string;
  conditionId: string;
  outcome: string;
  title: string;
  entries: number;
  first: number;
  shares: number; // a ganhar
  stake: number; // shares × preço (sem taxa)
  fee: number;
  odd: number; // odd média ponderada = shares / aposta
  net: number; // custo mostrado = aposta − taxa (mesma regra das Entradas)
  ret: number; // quanto voltou (venda + resgate + valor atual), proporcional às shares deste dia
  pnl: number; // ret − (aposta + taxa)
  status: HistStatus;
};
export type HistDay = { day: string; time: number; rows: HistRow[]; entries: number; net: number; win: number; pnl: number };

const lisDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit" });
const norm = (s: string) => s.trim().toLowerCase();

export function aggregateHistory(h: History, held: Map<string, Held>): HistDay[] {
  // Por posição (assetId): compras, vendas e resgates na janela.
  type Asset = { bought: number; soldShares: number; soldUsd: number; redeemUsd: number; conditionId: string; outcome: string };
  const assets = new Map<string, Asset>();
  const asset = (t: { assetId: string; conditionId: string; outcome: string }) => {
    let a = assets.get(t.assetId);
    if (!a) assets.set(t.assetId, (a = { bought: 0, soldShares: 0, soldUsd: 0, redeemUsd: 0, conditionId: t.conditionId, outcome: t.outcome }));
    return a;
  };
  for (const t of h.trades) {
    const a = asset(t);
    if (t.side === "BUY") a.bought += t.shares;
    else {
      a.soldShares += t.shares;
      a.soldUsd += Math.max(0, t.cost - t.fee);
    }
  }
  // Resgate: vai para o lado (outcome) resgatado; sem outcome, divide entre os lados do mercado pelas shares compradas.
  for (const r of h.redeems) {
    if (r.amount <= 0) continue;
    const side = [...assets.values()].filter((a) => a.conditionId === r.conditionId);
    const exact = r.outcome ? side.filter((a) => norm(a.outcome) === norm(r.outcome)) : [];
    const targets = exact.length ? exact : side;
    const total = targets.reduce((s, a) => s + a.bought, 0);
    for (const a of targets) a.redeemUsd += total > 0 ? (r.amount * a.bought) / total : r.amount / targets.length;
  }

  const status = (assetId: string, a: Asset): HistStatus => {
    const p = held.get(assetId);
    if (p && p.size > 0.0001) return p.redeemable ? (p.value > 0 ? "Resgatar" : "Perdeu") : "Aberta";
    if (a.redeemUsd > 0.005) return "Ganhou";
    if (a.soldShares > 0.01) return "Vendida";
    return "Perdeu";
  };

  // Uma linha por (dia de Lisboa, posição).
  const rows = new Map<string, HistRow & { day: string }>();
  for (const t of h.trades) {
    if (t.side !== "BUY") continue;
    const day = lisDay.format(new Date(t.time));
    const key = `${day}|${t.assetId}`;
    let r = rows.get(key);
    if (!r) {
      r = { key, day, assetId: t.assetId, conditionId: t.conditionId, outcome: t.outcome, title: t.title, entries: 0, first: t.time, shares: 0, stake: 0, fee: 0, odd: 0, net: 0, ret: 0, pnl: 0, status: "Aberta" };
      rows.set(key, r);
    }
    r.entries++;
    r.first = Math.min(r.first, t.time);
    r.shares += t.shares;
    r.stake += t.cost;
    r.fee += t.fee;
    if (!r.title && t.title) r.title = t.title;
  }

  const days = new Map<string, HistDay>();
  for (const r of rows.values()) {
    const a = assets.get(r.assetId)!;
    const p = held.get(r.assetId);
    const heldSize = p?.size ?? 0;
    const back = a.soldUsd + a.redeemUsd + (p?.value ?? 0);
    // Base do rateio: o maior entre o comprado na janela e o que saiu/ficou (compras antigas, fora da janela, não inflam o dia).
    const base = Math.max(a.bought, a.soldShares + a.redeemUsd + heldSize);
    r.ret = base > 0 ? back * (r.shares / base) : 0;
    r.pnl = r.ret - (r.stake + r.fee);
    r.odd = r.stake > 0 ? r.shares / r.stake : 0;
    r.net = r.stake - r.fee;
    r.status = status(r.assetId, a);
    let d = days.get(r.day);
    if (!d) days.set(r.day, (d = { day: r.day, time: r.first, rows: [], entries: 0, net: 0, win: 0, pnl: 0 }));
    d.rows.push(r);
    d.time = Math.min(d.time, r.first);
    d.entries += r.entries;
    d.net += r.net;
    d.win += r.shares;
    d.pnl += r.pnl;
  }
  const out = [...days.values()].sort((x, y) => (x.day < y.day ? 1 : -1));
  for (const d of out) d.rows.sort((x, y) => x.first - y.first || (x.assetId < y.assetId ? -1 : 1));
  return out;
}
