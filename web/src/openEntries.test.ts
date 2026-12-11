import { expect, test } from "bun:test";
import { openEntries } from "./openEntries";
import type { DeskEntry } from "./api";

let n = 0;
const e = (side: "BUY" | "SELL", shares: number, price: number, time: number, assetId = "A"): DeskEntry => ({
  id: `x${n++}`, time, conditionId: "C", assetId, outcome: "T", title: "", side, shares, price, cost: shares * price, txHash: "t", source: "activity",
});

test("duas compras iguais viram duas linhas e somam como na Polymarket", () => {
  const r = openEntries([e("BUY", 23.8, 0.42, 1000), e("BUY", 23.8, 0.42, 1000)]);
  expect(r.length).toBe(2);
  expect(r.reduce((a, x) => a + x.shares, 0)).toBeCloseTo(47.6, 6);
  expect(r.reduce((a, x) => a + x.cost, 0)).toBeCloseTo(19.992, 6);
});

test("cashout total com sobra de arredondamento tira a entrada", () => {
  expect(openEntries([e("BUY", 45.454546, 0.22, 1000), e("SELL", 45.45, 0.16, 2000)])).toEqual([]);
});

test("cashout parcial reduz a compra mais antiga primeiro (FIFO)", () => {
  const b1 = e("BUY", 20, 0.4, 1000), b2 = e("BUY", 10, 0.5, 2000);
  const r = openEntries([b1, b2, e("SELL", 25, 0.6, 3000)]);
  expect(r.length).toBe(1);
  expect(r[0].id).toBe(b2.id);
  expect(r[0].shares).toBeCloseTo(5, 6);
  expect(r[0].cost).toBeCloseTo(2.5, 6);
  expect(r[0].price).toBe(0.5);
});

test("compra, venda total, compra de novo: só a nova aparece inteira", () => {
  const b2 = e("BUY", 10, 0.3, 3000);
  const r = openEntries([e("BUY", 10, 0.5, 1000), e("SELL", 10, 0.6, 2000), b2]);
  expect(r).toEqual([b2]);
});

test("venda registrada antes da compra (relógios diferentes) ainda consome", () => {
  expect(openEntries([e("SELL", 10, 0.6, 999), e("BUY", 10, 0.5, 1000)])).toEqual([]);
});

test("lados diferentes não se misturam", () => {
  const r = openEntries([e("BUY", 10, 0.5, 1000, "A"), e("SELL", 10, 0.5, 2000, "B")]);
  expect(r.length).toBe(1);
});

test("cashout feito na mesa esconde na hora; compra nova depois continua", () => {
  const novo = e("BUY", 5, 0.5, 5000);
  const r = openEntries([e("BUY", 10, 0.5, 1000), novo], { A: 3000 });
  expect(r).toEqual([novo]);
});

test("ordem parcialmente preenchida: linha com as shares executadas", () => {
  const r = openEntries([e("BUY", 12.5, 0.4, 1000)]);
  expect(r[0].shares).toBe(12.5);
  expect(r[0].cost).toBeCloseTo(5, 6);
});

test("cashout parcial reduz a taxa na mesma proporção", () => {
  const b = { ...e("BUY", 15.625, 0.32, 1000), fee: 0.17 };
  const r = openEntries([b, e("SELL", 5.625, 0.4, 2000)]);
  expect(r[0].cost).toBeCloseTo(3.2, 6);
  expect(r[0].fee!).toBeCloseTo(0.17 * 10 / 15.625, 6);
});

test("cashout pela linha tira AQUELA linha, não a compra mais antiga", () => {
  const old = e("BUY", 19.6, 0.5, 1000), a = e("BUY", 16.94, 0.59, 2000), b = e("BUY", 17.24, 0.58, 2000);
  // Antes da venda aparecer no histórico: só o registro local
  let r = openEntries([old, a, b], {}, { [b.id]: 17.24 });
  expect(r.map((x) => x.id)).toEqual([old.id, a.id]);
  // Depois que o histórico mostra a venda: não desconta duas vezes
  r = openEntries([old, a, b, e("SELL", 17.24, 0.55, 3000)], {}, { [b.id]: 17.24 });
  expect(r.map((x) => x.id)).toEqual([old.id, a.id]);
  expect(r[0].shares).toBeCloseTo(19.6, 6);
});

test("venda de fora da mesa continua FIFO junto com uma venda com dono", () => {
  const old = e("BUY", 10, 0.5, 1000), b = e("BUY", 10, 0.5, 2000), c = e("BUY", 10, 0.5, 2500);
  const r = openEntries([old, b, c, e("SELL", 4, 0.5, 2600), e("SELL", 10, 0.5, 3000)], {}, { [c.id]: 10 });
  expect(r.map((x) => x.id)).toEqual([old.id, b.id]);
  expect(r[0].shares).toBeCloseTo(6, 6);
});

test("ordem fixa: linhas não trocam de lugar e as novas entram embaixo", async () => {
  const { StableOrder } = await import("./openEntries");
  const s = new StableOrder();
  const id = (x: { id: string }) => x.id, t = (x: { t: number }) => x.t;
  expect(s.sort([{ id: "b", t: 2 }, { id: "a", t: 1 }], id, t).map(id)).toEqual(["a", "b"]);
  // horário mudou (fonte diferente) e chegou uma nova mais antiga: nada se move, a nova vai para o fim
  expect(s.sort([{ id: "b", t: 0 }, { id: "c", t: -5 }, { id: "a", t: 9 }], id, t).map(id)).toEqual(["a", "b", "c"]);
});

test("fills parciais da mesma ordem limite viram uma linha só; ordens diferentes não", () => {
  const f1 = { ...e("BUY", 13.18, 0.44, 1000), orderId: "O1" }, f2 = { ...e("BUY", 9.54, 0.44, 2000), orderId: "O1" };
  const other = { ...e("BUY", 5, 0.44, 1500), orderId: "O2" };
  const r = openEntries([f2, other, f1]);
  expect(r.length).toBe(2);
  const g = r.find((x) => x.id === "ord:O1")!;
  expect(g.shares).toBeCloseTo(22.72, 6);
  expect(g.cost).toBeCloseTo(22.72 * 0.44, 6);
  expect(g.price).toBeCloseTo(0.44, 6);
  expect(g.time).toBe(1000);
  expect(g.fills).toBe(2);
  // cashout da linha agrupada
  expect(openEntries([f1, f2, other], {}, { "ord:O1": 22.72 }).map((x) => x.id)).toEqual([other.id]);
});
