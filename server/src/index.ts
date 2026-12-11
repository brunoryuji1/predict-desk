// Servidor local da mesa. Só escuta em 127.0.0.1.
// Proteção contra sites maliciosos chamando localhost: token por instalação + checagem de Origin.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import { config } from "./config";
import { log } from "./log";
import { clobRtt, DeskError, initSecure, secureStatus, startKeepWarm } from "./poly";
import { listEvents, onEventsChanged, startEventsLoop } from "./markets";
import { getAccount, onAccountChanged, refreshAccount, startAccountLoop } from "./account";
import { getHolders } from "./holders";
import { feedUserEvent, getOrderStatus, listPendingOrders, onOrderUpdate, placeOrder, recheckOrder, repostOrder, startWarmLoop, tokenBalance, warmMarket, type OrderRequest } from "./orders";
import { onUserEvent, startUserStream, userStreamUp } from "./userStream";
import { cancel, getOpenOrders, onOpenOrdersChanged, startOpenOrdersLoop } from "./openOrders";
import { getEntries, invalidateEntries } from "./trades";
import { getHistory, invalidateHistory } from "./history";

// ---------- token local ----------
mkdirSync(config.secretsDir, { recursive: true });
const tokenPath = resolve(config.secretsDir, "desk-token");
const TOKEN = existsSync(tokenPath)
  ? readFileSync(tokenPath, "utf8").trim()
  : (() => {
      const t = crypto.randomUUID().replace(/-/g, "");
      writeFileSync(tokenPath, t, { mode: 0o600 });
      return t;
    })();

const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${config.port}`,
  `http://localhost:${config.port}`,
  "http://127.0.0.1:5173",
  "http://localhost:5173",
]);

function authorized(req: Request, url: URL): boolean {
  const origin = req.headers.get("origin");
  if (origin && !ALLOWED_ORIGINS.has(origin)) return false;
  const tok = req.headers.get("x-desk-token") ?? url.searchParams.get("t");
  return tok === TOKEN;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

// ---------- WebSocket para o navegador ----------
type WsData = { id: number };
const sockets = new Set<ServerWebSocket<WsData>>();
const send = (ws: ServerWebSocket<WsData>, type: string, data: unknown) =>
  ws.send(JSON.stringify({ type, data }, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
const broadcast = (type: string, data: unknown) => {
  if (!sockets.size) return;
  const msg = JSON.stringify({ type, data }, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
  for (const ws of sockets) ws.send(msg);
};
const status = () => ({ ...secureStatus(), clobRttMs: Math.round(clobRtt), userStream: userStreamUp });

onEventsChanged((e) => broadcast("events", e));
onAccountChanged((a) => broadcast("account", a));
// Fills em tempo real também alimentam o acompanhamento das ordens (sem esperar a próxima consulta).
onUserEvent(feedUserEvent);
onUserEvent((e) => broadcast("user", e));
onOpenOrdersChanged((o) => broadcast("orders", o));
// Ciclo de vida de cada ordem (enviando → processando/verificando → enviada/falhou/travada), em tempo real.
onOrderUpdate((o) => broadcast("order", o));
// Entradas por partida: a cada fill, avisa o navegador para recarregar
// (de novo após 4 s e 20 s, quando o data-api já indexou a transação).
let entriesTimers: ReturnType<typeof setTimeout>[] = [];
onUserEvent((e: any) => {
  if ((e?.type ?? e?.event_type) !== "trade") return;
  const hint = () => {
    invalidateEntries();
    invalidateHistory();
    broadcast("entries-changed", { at: Date.now() });
  };
  hint();
  for (const t of entriesTimers) clearTimeout(t);
  entriesTimers = [setTimeout(hint, 4_000), setTimeout(hint, 20_000)];
});
setInterval(() => broadcast("status", status()), 5_000);

// ---------- estáticos (build do frontend) ----------
function serveStatic(path: string): Response | null {
  if (!existsSync(config.webDist)) return null;
  const file = resolve(config.webDist, "." + (path === "/" ? "/index.html" : path));
  if (!file.startsWith(config.webDist)) return null;
  const f = Bun.file(file);
  if (path === "/" || !existsSync(file)) {
    const html = readFileSync(resolve(config.webDist, "index.html"), "utf8").replace(
      "</head>",
      `<meta name="desk-token" content="${TOKEN}"></head>`,
    );
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  }
  return new Response(f, { headers: { "cache-control": "public, max-age=31536000, immutable" } });
}

let nextId = 1;
const server = Bun.serve<WsData>({
  hostname: config.host,
  port: config.port,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const p = url.pathname;

    if (!p.startsWith("/api") && p !== "/ws") {
      return serveStatic(p) ?? new Response("Frontend não compilado. Rode: bun run build (em web/)", { status: 404 });
    }
    if (!authorized(req, url)) return json({ error: "não autorizado" }, 401);

    if (p === "/ws") {
      return srv.upgrade(req, { data: { id: nextId++ } }) ? undefined : json({ error: "upgrade falhou" }, 400);
    }

    try {
      if (p === "/api/status") return json(status());
      if (p === "/api/events") return json(listEvents());
      if (p === "/api/account") {
        if (url.searchParams.has("refresh")) await refreshAccount();
        return json(getAccount());
      }
      if (p === "/api/holders") {
        const id = url.searchParams.get("conditionId");
        if (!id) return json({ error: "conditionId obrigatório" }, 400);
        return json(await getHolders(id, Number(url.searchParams.get("limit") ?? 6)));
      }
      if (p === "/api/warm" && req.method === "POST") {
        const { assetIds } = (await req.json()) as { assetIds: string[] };
        warmMarket(assetIds ?? []).catch(() => {});
        return json({ ok: true });
      }
      if (p === "/api/entries") {
        const ids = (url.searchParams.get("conditionIds") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
        if (!ids.length) return json({ error: "conditionIds obrigatório" }, 400);
        if (ids.length > 60) return json({ error: "conditionIds demais (máx. 60)" }, 400);
        const sideParam = (url.searchParams.get("side") ?? "BUY").toUpperCase();
        const side = sideParam === "ALL" || sideParam === "SELL" ? sideParam : "BUY";
        return json(await getEntries(ids, { side }));
      }
      if (p === "/api/history") return json(await getHistory(Number(url.searchParams.get("days") ?? 30) || 30));
      if (p === "/api/balance") {
        const id = url.searchParams.get("assetId");
        if (!id) return json({ error: "assetId obrigatório" }, 400);
        return json({ shares: await tokenBalance(id, 0) });
      }
      if (p === "/api/open-orders") return json(getOpenOrders());
      if (p === "/api/cancel" && req.method === "POST") {
        const body = (await req.json()) as { orderId?: string; assetId?: string };
        return json(await cancel(body));
      }
      if (p === "/api/order" && req.method === "POST") {
        const body = (await req.json()) as OrderRequest;
        return json(await placeOrder(body));
      }
      if (p === "/api/order-status") {
        const st = getOrderStatus(url.searchParams.get("clientId") ?? "");
        return st ? json(st) : json({ error: "ordem desconhecida", code: "UNKNOWN" }, 404);
      }
      if (p === "/api/order/recheck" && req.method === "POST") {
        const { clientId } = (await req.json()) as { clientId: string };
        return json(await recheckOrder(clientId));
      }
      if (p === "/api/order/repost" && req.method === "POST") {
        const { clientId } = (await req.json()) as { clientId: string };
        return json(await repostOrder(clientId));
      }
      return json({ error: "rota inexistente" }, 404);
    } catch (e) {
      if (e instanceof DeskError) return json({ error: e.message, code: e.code }, e.status);
      log.error(`${p}: ${String(e)}`);
      return json({ error: String((e as any)?.message ?? e) }, 500);
    }
  },
  websocket: {
    open(ws) {
      sockets.add(ws);
      send(ws, "status", status());
      send(ws, "events", listEvents());
      send(ws, "account", getAccount());
      send(ws, "orders", getOpenOrders());
      for (const o of listPendingOrders()) send(ws, "order", o);
    },
    message(ws, msg) {
      if (msg === "ping") ws.send("pong");
    },
    close(ws) {
      sockets.delete(ws);
    },
  },
});

log.info(`predict-desk em http://${server.hostname}:${server.port}  (ordens reais: ${config.tradingEnabled ? "LIGADAS" : "desligadas"})`);

startKeepWarm();
startEventsLoop();
await initSecure();
if (secureStatus().authenticated) {
  startAccountLoop();
  startUserStream();
  startWarmLoop();
  startOpenOrdersLoop();
}
