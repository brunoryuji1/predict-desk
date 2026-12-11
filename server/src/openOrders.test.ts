// Lista de ordens abertas: ordem colocada/cancelada por nós aparece/sai na hora,
// e uma consulta ao CLOB que começou antes da mudança não a desfaz.
import { describe, expect, mock, test } from "bun:test";

let pages: any[][] = [];
let gate: Promise<void> | null = null;
mock.module("./poly", () => ({
  DeskError: class extends Error {},
  describeError: (e: unknown) => String(e),
  withTimings: async (fn: () => Promise<unknown>) => ({ result: await fn(), timings: [] }),
  getSecure: () => ({
    async *listOpenOrders() {
      const snapshot = pages; // o que o CLOB "tem" no instante em que a consulta começa
      if (gate) await gate;
      yield { items: snapshot.flat() };
    },
    cancelOrder: async ({ orderId }: { orderId: string }) => ({ canceled: [orderId], notCanceled: {} }),
    cancelOrders: async ({ orderIds }: { orderIds: string[] }) => ({ canceled: orderIds, notCanceled: {} }),
  }),
}));
mock.module("./log", () => ({ log: { info() {}, warn() {}, debug() {}, error() {} } }));

const { addLocalOrder, cancel, getOpenOrders, onOpenOrdersChanged, refreshOpenOrders } = await import("./openOrders");

const raw = (id: string, price = 0.4) => ({ id, assetId: "A", conditionId: "C", side: "buy", price: String(price), originalSize: "25", sizeMatched: "0", createdAt: "2026-12-04T10:00:00Z" });
const local = (id: string) => ({ id, assetId: "A", conditionId: "C", side: "BUY", price: 0.4, size: 25, matched: 0, remaining: 25, createdAt: "x" });
const ids = () => getOpenOrders().map((o) => o.id).sort();

describe("ordens abertas", () => {
  test("ordem nova aparece na hora e avisa os ouvintes", async () => {
    pages = [];
    await refreshOpenOrders();
    let calls = 0;
    const off = onOpenOrdersChanged(() => calls++);
    addLocalOrder(local("n1"));
    expect(ids()).toEqual(["n1"]);
    expect(calls).toBe(1);
    off();
  });

  test("consulta antiga (sem a ordem) não apaga a ordem nova", async () => {
    pages = [];
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const p = refreshOpenOrders(); // começou antes de a ordem existir
    addLocalOrder(local("n2"));
    open();
    gate = null;
    await p;
    expect(ids()).toContain("n2");
  });

  test("consulta nova sem a ordem (executada/cancelada fora) a remove", async () => {
    pages = [[raw("other")]];
    await refreshOpenOrders();
    await refreshOpenOrders(); // a 2ª roda depois da adição
    expect(ids()).toEqual(["other"]);
  });

  test("cancelamento tira na hora e consulta antiga não traz de volta", async () => {
    pages = [[raw("c1"), raw("c2")]];
    await refreshOpenOrders();
    expect(ids()).toEqual(["c1", "c2"]);
    let open!: () => void;
    gate = new Promise((r) => (open = r));
    const p = refreshOpenOrders(); // ainda vê c1 no CLOB
    const r = await cancel({ orderId: "c1" });
    expect(r.canceled).toEqual(["c1"]);
    expect(ids()).toEqual(["c2"]);
    pages = [[raw("c2")]]; // o CLOB já não lista c1; a consulta em andamento ainda tem a foto antiga
    open();
    gate = null;
    await p;
    expect(ids()).toEqual(["c2"]);
    await refreshOpenOrders();
    expect(ids()).toEqual(["c2"]);
  });
});
