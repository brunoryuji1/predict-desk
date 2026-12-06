import { expect, test } from "bun:test";
import { aggregateHistory, type Held } from "./history";
import type { History, HistoryTrade } from "./api";

const T0 = Date.UTC(2026, 11, 5, 12); // 05/12 12:00 Lisboa
const DAY = 86_400_000;
const buy = (assetId: string, shares: number, price: number, time: number, extra: Partial<HistoryTrade> = {}): HistoryTrade => ({
  time, conditionId: "c-" + assetId[0], assetId, outcome: assetId === "a1" ? "Liquid" : "Yandex", title: "Dota 2: Liquid vs Yandex - Game 1 Winner",
  side: "BUY", shares, price, cost: shares * price, fee: 0, ...extra,
});
const h = (trades: HistoryTrade[], redeems: History["redeems"] = []): History => ({ since: 0, trades, redeems, truncated: false });

test("agrega por dia e posição: entradas, odd média, custo, a ganhar", () => {
  const days = aggregateHistory(h([buy("a1", 10, 0.4, T0), buy("a1", 20, 0.5, T0 + 3600e3, { fee: 0.2 })]), new Map());
  expect(days.length).toBe(1);
  const r = days[0].rows[0];
  expect(r.entries).toBe(2);
  expect(r.shares).toBe(30);
  expect(r.stake).toBeCloseTo(14);
  expect(r.odd).toBeCloseTo(30 / 14);
  expect(r.net).toBeCloseTo(13.8);
  expect(r.status).toBe("Perdeu");
  expect(r.pnl).toBeCloseTo(-14.2);
});

test("dias separados, mais recente primeiro; resgate rateado pelas shares de cada dia", () => {
  const days = aggregateHistory(
    h([buy("a1", 10, 0.5, T0), buy("a1", 30, 0.5, T0 + DAY)], [{ time: T0 + 2 * DAY, conditionId: "c-a", outcome: "Liquid", amount: 40 }]),
    new Map(),
  );
  expect(days.map((d) => d.day)).toEqual(["2026-12-06", "2026-12-05"]);
  expect(days[0].rows[0].status).toBe("Ganhou");
  expect(days[0].rows[0].ret).toBeCloseTo(30);
  expect(days[1].rows[0].pnl).toBeCloseTo(5);
});

test("aberta usa o valor atual; venda conta como retorno", () => {
  const held = new Map<string, Held>([["a1", { size: 10, value: 7, redeemable: false }]]);
  const sell: HistoryTrade = { ...buy("a1", 10, 0.8, T0 + 60e3), side: "SELL" };
  const r = aggregateHistory(h([buy("a1", 20, 0.5, T0), sell]), held)[0].rows[0];
  expect(r.status).toBe("Aberta");
  expect(r.ret).toBeCloseTo(15);
  expect(r.pnl).toBeCloseTo(5);
});
