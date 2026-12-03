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
