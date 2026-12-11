// Ciclo de vida das ordens: nunca fica sem resposta, motivo claro, e verificação na corretora sem duplicar.
import { beforeEach, describe, expect, mock, test } from "bun:test";

let cur: any = null;
let post: (o: any) => Promise<any>;
let lookup: (id: string) => Promise<any>;
let trades: any[] = [];
let posts = 0;
const HASH = "0xabc0000000000000000000000000000000000000000000000000000000000def";

class DeskError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}
mock.module("./poly", () => ({
  DeskError,
  describeError: (e: any) => (e?.message ? String(e.message) : String(e)),
  runOp: (ctx: any, fn: () => Promise<any>) => ((cur = ctx), fn()),
  withTimings: async (fn: () => Promise<unknown>) => ({ result: await fn(), timings: [] }),
  getSecure: () => ({
    createMarketOrder: async (r: any) => ((cur.orderHash = HASH), { signed: true, ...r }),
    createLimitOrder: async (r: any) => ((cur.orderHash = HASH), { signed: true, ...r }),
    postOrder: (o: any) => {
      posts++;
      if (cur.signal?.aborted) return Promise.reject(new Error("aborted"));
      cur.posted = true;
      return post(o);
    },
    fetchOrder: ({ orderId }: any) => lookup(orderId),
    listAccountTrades: () => ({ firstPage: async () => (tradeReads++, { items: trades }) }),
  }),
}));
mock.module("./log", () => ({ log: { info() {}, warn() {}, debug() {}, error() {} } }));
mock.module("./config", () => ({ config: { tradingEnabled: true, maxOrderUsd: 1000, builderCode: "" } }));
let delaySec = 0;
let tradeReads = 0;
mock.module("./markets", () => ({ findMarketByAsset: () => ({ tickSize: 0.01, minSize: 5, conditionId: "C", delaySec }) }));
mock.module("./account", () => ({ refreshAccount: async () => {} }));
mock.module("./openOrders", () => ({ addLocalOrder() {}, refreshOpenOrders() {} }));
mock.module("@polymarket/client/actions", () => ({ createMarketOrder: async () => ({}), fetchBalanceAllowance: async () => ({ balance: "100000000" }) }));

const { placeOrder, recheckOrder, repostOrder, onOrderUpdate, feedUserEvent } = await import("./orders");
const never = () => new Promise<any>(() => {});
let n = 0;
const buy = (over: any = {}) => ({ clientId: `c${++n}`, assetId: "A", side: "BUY" as const, amount: 10, limitPrice: 0.5, orderType: "FAK" as const, ...over });

beforeEach(() => {
  trades = [];
  posts = 0;
  delaySec = 0;
  tradeReads = 0;
  lookup = async () => undefined;
});

describe("ciclo de vida da ordem", () => {
  test("executada na hora", async () => {
    post = async () => ({ ok: true, orderId: HASH, status: "matched", makingAmount: "10", takingAmount: "20" });
    const r = await placeOrder(buy());
    expect(r.state).toBe("enviada");
    expect(r.sent).toBe(true);
    expect(r.filledShares).toBe(20);
  });

  test("recusada pela corretora: falhou com motivo, pode tentar de novo", async () => {
    post = async () => ({ ok: false, code: "X", message: "not enough balance / allowance" });
    const r = await placeOrder(buy());
    expect(r.state).toBe("falhou");
    expect(r.error).toContain("Saldo");
    expect(r.canRetry).toBe(true);
  });

  test("clique duplo (mesmo clientId) não envia duas vezes", async () => {
    post = async () => ({ ok: true, orderId: HASH, status: "matched", makingAmount: "10", takingAmount: "20" });
    const req = buy();
    const [a, b] = await Promise.all([placeOrder(req), placeOrder(req)]);
    expect(posts).toBe(1);
    expect(a.state).toBe(b.state);
  });

  test("delayed → resultado real", async () => {
    post = async () => ({ ok: true, orderId: HASH, status: "delayed", makingAmount: "0", takingAmount: "0" });
    let calls = 0;
    lookup = async () => (++calls < 2 ? { status: "delayed", sizeMatched: "0" } : { status: "MATCHED", sizeMatched: "20", price: "0.5" });
    const states: string[] = [];
    const off = onOrderUpdate((o) => states.push(o.state));
    const r = await placeOrder(buy());
    off();
    expect(states).toContain("processando");
    expect(r.state).toBe("enviada");
    expect(r.filledShares).toBe(20);
  });

  test("delayed: só consulta perto do fim do atraso e usa o fill do WebSocket (sem REST de trades)", async () => {
    delaySec = 0.4;
    post = async () => ({ ok: true, orderId: HASH, status: "delayed", makingAmount: "0", takingAmount: "0" });
    const t0 = performance.now();
    let matchedAt = Infinity;
    const lookups: number[] = [];
    lookup = async () => {
      lookups.push(performance.now() - t0);
      return performance.now() >= matchedAt ? { status: "MATCHED", sizeMatched: "20", price: "0.5" } : { status: "delayed", sizeMatched: "0" };
    };
    setTimeout(() => {
      matchedAt = performance.now();
      feedUserEvent({
        topic: "user",
        type: "trade",
        payload: { id: "t1", takerOrderId: HASH, status: "MATCHED", makerOrders: [{ assetId: "A", matchedAmount: "12", price: "0.45" }, { assetId: "A", matchedAmount: "8", price: "0.5" }] },
      });
    }, 430);
    const r = await placeOrder(buy());
    const ms = performance.now() - t0;
    expect(r.state).toBe("enviada");
    expect(r.filledShares).toBe(20);
    expect(r.spent).toBeCloseTo(12 * 0.45 + 8 * 0.5, 6);
    expect(r.phases?.via).toBe("ws");
    expect(tradeReads).toBe(0);
    expect(Math.min(...lookups)).toBeGreaterThan(250); // nada de consultas durante o atraso
    expect(ms).toBeLessThan(520); // acordou pelo WebSocket, não pela próxima volta de consulta
  });

  test("resposta perdida, corretora confirma que recebeu e executou", async () => {
    post = async () => {
      throw Object.assign(new Error("socket hang up"), { name: "TransportError" });
    };
    lookup = async () => ({ status: "MATCHED", sizeMatched: "20", price: "0.5" });
    const states: string[] = [];
    const off = onOrderUpdate((o) => states.push(o.state));
    const r = await placeOrder(buy());
    off();
    expect(states).toContain("verificando");
    expect(r.state).toBe("enviada");
    expect(r.sent).toBe(true);
    expect(r.filledShares).toBe(20);
  });

  test("resposta perdida e a corretora não conhece a ordem: falhou, não chegou, pode tentar de novo", async () => {
    post = async () => {
      throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    };
    const r = await placeOrder(buy());
    expect(r.state).toBe("falhou");
    expect(r.sent).toBe(false);
    expect(r.code).toBe("NOT_SENT");
    expect(r.canRetry).toBe(true);
  }, 15_000);

  test("envio não responde: aborta em 8 s e verifica (nunca fica em 'enviando')", async () => {
    post = never;
    lookup = async () => ({ status: "UNMATCHED", sizeMatched: "0" });
    const r = await placeOrder(buy());
    expect(r.state).toBe("enviada");
    expect(r.filledShares).toBe(0);
    expect(r.canRetry).toBe(true);
  }, 15_000);

  test("corretora inalcançável na verificação: travada, com verificar/reenviar; reenvio usa a MESMA ordem", async () => {
    post = never;
    lookup = async () => {
      throw Object.assign(new Error("ECONNRESET"), { name: "TransportError" });
    };
    const req = buy();
    const r = await placeOrder(req);
    expect(r.state).toBe("travada");
    expect(r.canRecheck).toBe(true);
    expect(r.canRepost).toBe(true);
    // reenvio: a corretora diz que já tinha essa ordem → confere pelo ID → executada
    let sentObj: any = null;
    post = async (o) => ((sentObj = o), { ok: false, code: "DUP", message: "order already exists" });
    lookup = async () => ({ status: "MATCHED", sizeMatched: "20", price: "0.5" });
    const again = await repostOrder(req.clientId);
    expect(sentObj?.signed).toBe(true);
    expect(again.state).toBe("enviada");
    expect(again.filledShares).toBe(20);
  }, 40_000);

  test("travada → verificar de novo", async () => {
    post = never;
    lookup = async () => {
      throw new Error("down");
    };
    const req = buy();
    expect((await placeOrder(req)).state).toBe("travada");
    lookup = async () => ({ status: "MATCHED", sizeMatched: "4", price: "0.5" });
    const r = await recheckOrder(req.clientId);
    expect(r.state).toBe("enviada");
    expect(r.filledShares).toBe(4);
  }, 40_000);

  test("validação falha antes de enviar: falhou, sent=false", async () => {
    const r = await placeOrder(buy({ amount: 5000 }));
    expect(r.state).toBe("falhou");
    expect(r.sent).toBe(false);
    expect(posts).toBe(0);
  });
});
