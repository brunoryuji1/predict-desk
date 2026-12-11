// Servidor de DEMONSTRAÇÃO (dados falsos) para testar a interface sem rede/chaves.
// Uso: bun scripts/mock.ts  → abra http://127.0.0.1:8787 e, no console do navegador:
//   localStorage.setItem("pd:marketWs", "ws://127.0.0.1:8787/mock-market"); location.reload()
import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";

const dist = resolve(import.meta.dir, "../web/dist");
const A = ["111", "222"], B = ["333", "444"];
const events = [
  {
    id: "e1", slug: "demo-aurora-playtime", title: "Dota 2: Aurora vs PlayTime (BO3) - DreamLeague Group Stage",
    sport: "dota2", league: "DreamLeague", startTime: new Date().toISOString(), live: true, ended: false,
    score: "000-000|1-0|Bo3", period: "2/3", teams: [{ name: "Aurora" }, { name: "PlayTime" }],
    markets: [
      { id: "m1", conditionId: "0xc1", question: "Match", group: "Vencedor da partida", type: "moneyline", outcomes: ["Aurora", "PlayTime"], assetIds: A, tickSize: 0.001, negRisk: false, acceptingOrders: true, version: "v1" },
      { id: "m2", conditionId: "0xc2", question: "Game 2", group: "Game 2 Winner", type: "child_moneyline", outcomes: ["Aurora", "PlayTime"], assetIds: B, tickSize: 0.01, negRisk: false, acceptingOrders: true, version: "v1" },
    ],
  },
  {
    id: "e2", slug: "demo-synapse-v", title: "Dota 2: Team Synapse vs V (BO3) - Esports Pro Circuit",
    sport: "dota2", league: "Esports Pro Circuit", startTime: new Date(Date.now() + 3600e3).toISOString(), live: false, ended: false,
    score: null, period: null, teams: [{ name: "Team Synapse" }, { name: "V" }],
    markets: [{ id: "m3", conditionId: "0xc3", question: "M", group: "Vencedor da partida", type: "moneyline", outcomes: ["Team Synapse", "V"], assetIds: ["555", "666"], tickSize: 0.01, negRisk: false, acceptingOrders: true, version: "v1" }],
  },
];
const account = {
  cash: 162.53, portfolio: 20.76, updatedAt: Date.now(),
  positions: [
    { assetId: "111", conditionId: "0xc1", title: "Aurora vs PlayTime", outcome: "Aurora", size: 15.87, avgPrice: 0.63, cost: 10, currentPrice: 0.84, value: 13.3, pnl: 3.3, redeemable: false },
    { assetId: "333", conditionId: "0xc2", title: "Dota 2: Aurora vs PlayTime - Game 2 Winner", outcome: "Aurora", size: 21.82, avgPrice: 0.458, cost: 10.05, currentPrice: 0.55, value: 12, pnl: 1.95, redeemable: false },
    // Mapa já fechado (fora do catálogo): rótulo e adversário saem do título.
    { assetId: "777", conditionId: "0xc9", title: "Dota 2: Team Liquid vs Team Yandex - Game 1 Winner", outcome: "Team Liquid", size: 110.51, avgPrice: 0.362, cost: 40.05, currentPrice: 0.0006, value: 0.06, pnl: -39.99, redeemable: false },
  ],
};
// Entradas demo: uma ordem limite executada em 2 partes (vira 1 linha) e uma compra a mercado.
const now = Date.now();
const ent = (id: string, shares: number, price: number, t: number, orderId?: string) => ({
  id, time: now - t, conditionId: "0xc1", assetId: "111", outcome: "Aurora", title: "Match", group: "Vencedor da partida",
  side: "BUY", shares, price, cost: shares * price, txHash: id, source: "activity", orderId,
});
const demoEntries = [ent("t3:111:4.2", 9.54, 0.44, 60e3, "O1"), ent("t2:111:5.8", 13.18, 0.44, 120e3, "O1"), ent("t1:111:6.33", 6.33, 0.63, 300e3, "O0")];
// Histórico demo: 3 dias com mapa ganho (resgatado), mapa perdido, cashout e posições ainda abertas.
function demoHistory() {
  const D = 86_400_000;
  const tr = (assetId: string, conditionId: string, outcome: string, title: string, shares: number, price: number, ago: number, side = "BUY") =>
    ({ time: now - ago, conditionId, assetId, outcome, title, side, shares, price, cost: shares * price, fee: side === "BUY" ? +(shares * price * 0.01).toFixed(2) : 0 });
  const nv = "Dota 2: Natus Vincere vs Xtreme Gaming - Game 2 Winner", tl = "Dota 2: Team Liquid vs Team Yandex - Game 1 Winner", ts = "Dota 2: Tundra vs Falcons (BO3) - DreamLeague";
  return {
    since: now - 30 * D, truncated: false,
    trades: [
      tr("111", "0xc1", "Aurora", "Dota 2: Aurora vs PlayTime (BO3) - DreamLeague", 15.87, 0.63, 300e3),
      tr("333", "0xc2", "Aurora", "Dota 2: Aurora vs PlayTime - Game 2 Winner", 21.82, 0.458, 200e3),
      ...[0.89, 1.67, 7.44, 10, 10, 10].map((c, i) => tr("777", "0xc9", "Team Liquid", tl, c / 0.36, 0.36, D + i * 600e3)),
      tr("801", "0xd1", "Natus Vincere", nv, 120 / 0.485, 0.485, D + 9e6), tr("802", "0xd1", "Xtreme Gaming", nv, 25.64, 0.39, D + 9.5e6),
      tr("901", "0xe1", "Tundra", ts, 30, 0.6, 2 * D), tr("901", "0xe1", "Tundra", ts, 18, 0.55, 2 * D + 3e5), tr("902", "0xe2", "Falcons", ts, 40, 0.4, 2 * D + 6e5),
      tr("902", "0xe2", "Falcons", ts, 40, 0.52, 2 * D - 4e6, "SELL"),
    ],
    redeems: [{ time: now - D / 2, conditionId: "0xd1", outcome: "Natus Vincere", amount: 247.42 }, { time: now - D, conditionId: "0xe1", outcome: "Tundra", amount: 48 }],
  };
}
const mid: Record<string, number> = { "111": 0.84, "222": 0.161, "333": 0.55, "444": 0.46, "555": 0.5, "666": 0.51, "777": 0.001 };
function book(id: string) {
  const m = mid[id] ?? 0.5;
  const lv = (k: number, s: number) => ({ price: (m + s * k * 0.001).toFixed(3), size: String(Math.round(50 + Math.random() * 1200)) });
  return { event_type: "book", asset_id: id, timestamp: String(Date.now()), bids: [1, 2, 3, 4, 5, 6, 7, 8].map((k) => lv(k, -1)), asks: [0, 1, 2, 3, 4, 5, 6, 7].map((k) => lv(k, 1)) };
}
const html = () => readFileSync(resolve(dist, "index.html"), "utf8").replace("</head>", `<meta name="desk-token" content="demo"></head>`);
const subs = new Set<any>();
const apps = new Set<any>();
let demoBalance = 29.05, demoOrder = 0, pendingSell = false;
Bun.serve<{ kind: string; ids: Set<string> }>({
  port: 8787, hostname: "127.0.0.1",
  fetch(req, srv) {
    const u = new URL(req.url);
    if (u.pathname === "/mock-market") return srv.upgrade(req, { data: { kind: "mkt", ids: new Set() } }) ? undefined : new Response("x");
    if (u.pathname === "/ws") return srv.upgrade(req, { data: { kind: "app", ids: new Set() } }) ? undefined : new Response("x");
    if (u.pathname === "/api/holders")
      return Response.json({
        [u.searchParams.get("conditionId") === "0xc1" ? "111" : "333"]: [1, 2, 3, 4, 5, 6].map((i) => ({ wallet: "0x" + i, name: `holder${i}`, amount: 100000 / i, avgPrice: 0.7, value: 80000 / i, pnl: (i % 2 ? 1 : -1) * 5000 * i })),
        [u.searchParams.get("conditionId") === "0xc1" ? "222" : "444"]: [1, 2, 3].map((i) => ({ wallet: "0x" + i, name: `0xF2${i}A19b`, amount: 15000 / i, avgPrice: 0.2, value: 3000 / i, pnl: 400000 / i })),
      });
    if (u.pathname === "/api/entries") return Response.json(demoEntries);
    if (u.pathname === "/api/history") return Response.json(demoHistory());
    if (u.pathname === "/api/balance") return Response.json({ shares: +demoBalance.toFixed(6) });
    // MOCK_ORDER=travada|falhou|verificando: imita os problemas de envio (ordem sem confirmação, recusada, resposta perdida).
    if (u.pathname === "/api/order/recheck" || u.pathname === "/api/order/repost")
      return req.json().then(async (o: any) => {
        await Bun.sleep(1200);
        return Response.json({ clientId: o.clientId, ok: true, state: "enviada", sent: true, orderId: "0xdemo-ok", status: "matched", filledShares: 11.9, spent: 10, avgPrice: 0.84, ms: 1200, timings: [], steps: [{ at: Date.now(), msg: "corretora confirma que recebeu a ordem (MATCHED)" }] });
      });
    if (u.pathname === "/api/order" && process.env.MOCK_ORDER)
      return req.json().then(async (o: any) => {
        const step = (msg: string) => ({ at: Date.now(), msg });
        const base = { clientId: o.clientId, assetId: o.assetId, side: o.side, ms: 0, timings: [] };
        const push = (data: any) => { for (const ws of apps) ws.send(JSON.stringify({ type: "order", data })); };
        push({ ...base, ok: false, state: "enviando", sent: false, steps: [step("recebida pelo servidor")] });
        await Bun.sleep(900);
        if (process.env.MOCK_ORDER === "falhou")
          return Response.json({ ...base, ok: false, state: "falhou", sent: true, code: "REJECTED", canRetry: true, error: "Saldo ou aprovação insuficiente · not enough balance / allowance", steps: [step("corretora recusou")] });
        push({ ...base, ok: false, state: "verificando", sent: null, steps: [step("recebida pelo servidor"), step("sem resposta do envio (tempo esgotado (8s) ao enviar à corretora); verificando na corretora…")] });
        await Bun.sleep(2500);
        return Response.json({ ...base, ok: false, state: "travada", sent: null, code: "UNCONFIRMED", canRecheck: true, canRepost: true, error: "Sem confirmação da corretora (falha de conexão com a corretora). A ordem pode ou não ter sido executada: verifique de novo ou reenvie a mesma ordem (não duplica).", steps: [step("travada")] });
      });
    if (u.pathname === "/api/order") {
      // Venda demo: o book absorve no máximo 5 shares por vez (mostra o progresso vendido / falta).
      // Cada ordem gera eventos do canal "user" (casada → minerada → confirmada) e a carteira muda ~1,5 s depois.
      return req.json().then(async (o: any) => {
        await Bun.sleep(300);
        const orderId = `0xdemo${++demoOrder}`;
        // MOCK_DELAYED=1: imita os mercados de esporte. A venda volta "delayed" com 0, casa inteira ~1,5 s depois,
        // e outra venda enviada nesse meio-tempo é recusada por saldo (como a CLOB faz).
        if (process.env.MOCK_DELAYED && o.side === "SELL") {
          if (pendingSell) return Response.json({ clientId: "x", ok: false, code: "RequestRejectedError", error: "Saldo ou aprovação insuficiente · not enough balance / allowance", ms: 200, timings: [] });
          const all = Math.min(o.shares, demoBalance);
          pendingSell = true;
          setTimeout(() => ((demoBalance -= all), (pendingSell = false)), 1500);
          return Response.json({ clientId: "x", orderId, ok: true, status: "delayed", filledShares: 0, spent: 0, ms: 90, timings: [] });
        }
        const f = o.side === "SELL" ? Math.min(5, o.shares) : 11.9;
        const userEvt = (status: string) => {
          const msg = JSON.stringify({ type: "user", data: { topic: "user", type: "trade", payload: { takerOrderId: orderId, status, size: String(f) } } });
          for (const ws of apps) ws.send(msg);
        };
        setTimeout(() => userEvt("MATCHED"), 50);
        setTimeout(() => userEvt("MINED"), 1200);
        setTimeout(() => (demoBalance += o.side === "SELL" ? -f : f), 1500);
        setTimeout(() => userEvt("CONFIRMED"), 2600);
        if (o.side !== "SELL") return Response.json({ clientId: "x", orderId, ok: true, status: "matched", filledShares: f, spent: 10, avgPrice: 0.84, ms: 142, timings: [] });
        return Response.json({ clientId: "x", orderId, ok: true, status: "matched", filledShares: f, spent: f * 0.83, avgPrice: 0.83, ms: 300, timings: [] });
      });
    }
    if (u.pathname.startsWith("/api")) return Response.json({ ok: true });
    const f = resolve(dist, "." + u.pathname);
    if (u.pathname !== "/" && existsSync(f)) return new Response(Bun.file(f));
    return new Response(html(), { headers: { "content-type": "text/html" } });
  },
  websocket: {
    open(ws) {
      if (ws.data.kind === "app") {
        apps.add(ws);
        ws.send(JSON.stringify({ type: "status", data: { authenticated: true, error: null, wallet: "0xdemo", tradingEnabled: true, maxOrderUsd: 500, clobRttMs: 4, userStream: true } }));
        ws.send(JSON.stringify({ type: "events", data: events }));
        ws.send(JSON.stringify({ type: "account", data: account }));
      } else subs.add(ws);
    },
    message(ws, msg) {
      if (ws.data.kind !== "mkt") return;
      if (msg === "PING") return ws.send("PONG");
      const m = JSON.parse(String(msg));
      for (const id of m.assets_ids ?? []) {
        if (m.operation === "unsubscribe") ws.data.ids.delete(id);
        else ws.data.ids.add(id);
      }
      if (m.operation !== "unsubscribe") ws.send(JSON.stringify((m.assets_ids ?? []).map(book)));
    },
    close(ws) { subs.delete(ws); apps.delete(ws); },
  },
});
// Mudanças de preço contínuas (~20/s) para observar a renderização.
setInterval(() => {
  for (const ws of subs)
    for (const id of ws.data.ids) {
      const m = mid[id] ?? 0.5;
      const k = Math.floor(Math.random() * 8);
      ws.send(JSON.stringify({ event_type: "price_change", timestamp: String(Date.now()), price_changes: [{ asset_id: id, side: "SELL", price: (m + k * 0.001).toFixed(3), size: String(Math.round(Math.random() * 1500)) }] }));
    }
}, 50);
console.log("mock em http://127.0.0.1:8787");
