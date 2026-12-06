// Histórico da conta: compras, vendas e resgates dos últimos N dias (data-api, `listActivity`).
// A agregação por dia e por posição fica na interface (web/src/history.ts); aqui só normaliza as linhas.
import { getSecure } from "./poly";

export type HistoryTrade = {
  time: number; // epoch ms
  conditionId: string;
  assetId: string;
  outcome: string;
  title: string;
  side: "BUY" | "SELL";
  shares: number;
  price: number;
  cost: number; // shares × preço (sem a taxa)
  fee: number; // taxa de taker paga por cima
};
export type HistoryRedeem = { time: number; conditionId: string; outcome: string; amount: number };
export type History = { since: number; trades: HistoryTrade[]; redeems: HistoryRedeem[]; truncated: boolean };

const num = (v: unknown) => (v == null || v === "" ? 0 : Number(v));
const CACHE_MS = 30_000;
const PAGE = 500;
const MAX_PAGES = 20;
const cache = new Map<number, { at: number; data: Promise<History> }>();

/** Esquece o cache (chamado a cada fill avisado pelo canal "user"). */
export function invalidateHistory() {
  cache.clear();
}

export function getHistory(days: number): Promise<History> {
  const d = Math.max(1, Math.min(365, Math.round(days)));
  const hit = cache.get(d);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.data;
  const data = load(d);
  cache.set(d, { at: Date.now(), data });
  data.catch(() => cache.delete(d));
  return data;
}

async function load(days: number): Promise<History> {
  const c = getSecure();
  const since = Date.now() - days * 86_400_000;
  const trades: HistoryTrade[] = [];
  const redeems: HistoryRedeem[] = [];
  let pages = 0;
  let truncated = false;
  for await (const page of c.listActivity({ type: ["TRADE", "REDEEM"], pageSize: PAGE, window: { start: new Date(since) } } as any)) {
    for (const a of page.items as any[]) {
      if (a.isCombo) continue;
      const time = Number(a.timestamp);
      if (time < since) continue;
      const type = String(a.type);
      if (type === "TRADE") {
        const shares = num(a.shares);
        const price = num(a.price);
        // "amount" inclui a taxa de taker; aposta = shares × preço (mesma regra das Entradas).
        const stake = shares * price;
        const amount = num(a.amount);
        const fee = amount - stake > 0.005 ? amount - stake : 0;
        trades.push({
          time,
          conditionId: String(a.conditionId),
          assetId: String(a.assetId ?? a.tokenId),
          outcome: a.outcome ?? "",
          title: a.title ?? "",
          side: String(a.side).toUpperCase() === "SELL" ? "SELL" : "BUY",
          shares,
          price,
          cost: fee ? stake : amount || stake,
          fee,
        });
      } else if (type === "REDEEM") {
        redeems.push({ time, conditionId: String(a.conditionId), outcome: a.outcome ?? "", amount: num(a.amount) });
      }
    }
    if (++pages >= MAX_PAGES) {
      truncated = true;
      break;
    }
  }
  return { since, trades, redeems, truncated };
}
