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

test("aberta usa o valor atual", () => {
  const held = new Map<string, Held>([["a1", { size: 20, value: 14, redeemable: false }]]);
  const r = aggregateHistory(h([buy("a1", 20, 0.5, T0)]), held)[0].rows[0];
  expect(r.status).toBe("Aberta");
  expect(r.ret).toBeCloseTo(14);
  expect(r.pnl).toBeCloseTo(4);
});

test("cashout de 1 de 2 entradas iguais: linha de cashout separada e a outra fica até o fim", () => {
  // Caso real: 2 compras de 35,71 sh a 0,28; uma vendida a 0,28 durante o jogo; a outra perdeu.
  const sell: HistoryTrade = { ...buy("a1", 35.714286, 0.28, T0 + 420e3), side: "SELL" };
  const days = aggregateHistory(
    h([buy("a1", 35.714286, 0.28, T0, { fee: 0.36 }), buy("a1", 35.714286, 0.28, T0 + 2e3, { fee: 0.36 }), sell]),
    new Map(),
  );
  const [hold, co] = days[0].rows;
  expect(days[0].entries).toBe(2);
  expect(hold.status).toBe("Perdeu");
  expect(hold.entries).toBe(1);
  expect(hold.shares).toBeCloseTo(35.71, 2);
  expect(hold.net).toBeCloseTo(9.64);
  expect(co.status).toBe("Cashout");
  expect(co.entries).toBe(1);
  expect(co.shares).toBeCloseTo(35.71, 2);
  expect(co.sellOdd).toBeCloseTo(1 / 0.28);
  expect(co.ret).toBeCloseTo(10);
  expect(co.pnl).toBeCloseTo(-0.36);
  expect(days[0].win).toBeCloseTo(35.71, 2); // a ganhar do dia não conta o que já foi vendido
});

test("venda sem shares iguais consome as compras mais antigas (FIFO)", () => {
  const sell: HistoryTrade = { ...buy("a1", 15, 0.8, T0 + 60e3), side: "SELL" };
  const rows = aggregateHistory(h([buy("a1", 10, 0.5, T0), buy("a1", 10, 0.5, T0 + 1e3), sell]), new Map())[0].rows;
  const co = rows.find((r) => r.status === "Cashout")!;
  const hold = rows.find((r) => r.status !== "Cashout")!;
  expect(co.entries).toBe(2);
  expect(co.shares).toBeCloseTo(15);
  expect(co.ret).toBeCloseTo(12);
  expect(hold.shares).toBeCloseTo(5);
});
