// Conexão direta navegador → WebSocket de mercado da Polymarket (zero saltos intermediários).
// - Um único socket para todos os books abertos; assinatura dinâmica (subscribe/unsubscribe).
// - PING a cada 10s; sem PONG em 5s = conexão zumbi → reconecta.
// - Reconexão com backoff; ao reconectar, reassina tudo e recebe snapshots novos.
// - Atualizações são agrupadas por frame (requestAnimationFrame): no máximo 1 render por frame.
import { createSignal, type Accessor } from "solid-js";

const URL_WS = localStorage.getItem("pd:marketWs") || "wss://ws-subscriptions-clob.polymarket.com/ws/market";

export type Level = { price: number; size: number };
export type Book = {
  bids: Map<number, number>;
  asks: Map<number, number>;
  lastTrade: number | null;
  updatedAt: number; // performance.now() do último evento
  serverTs: number; // timestamp do evento (ms) informado pela Polymarket
  tick: number | null;
  ready: boolean;
};

const books = new Map<string, Book>();
const versions = new Map<string, [Accessor<number>, (v: number) => void]>();
const refCount = new Map<string, number>();
const dirty = new Set<string>();
let rafScheduled = false;

const [connState, setConnState] = createSignal<"conectando" | "online" | "offline">("conectando");
const [lagMs, setLagMs] = createSignal<number | null>(null); // atraso servidor→navegador (estimado)
const [pingMs, setPingMs] = createSignal<number | null>(null);
export { connState, lagMs, pingMs };

function versionSignal(assetId: string) {
  let v = versions.get(assetId);
  if (!v) {
    const [get, set] = createSignal(0, { equals: false });
    v = [get, set];
    versions.set(assetId, v);
  }
  return v;
}

function bookOf(assetId: string): Book {
  let b = books.get(assetId);
  if (!b) {
    b = { bids: new Map(), asks: new Map(), lastTrade: null, updatedAt: 0, serverTs: 0, tick: null, ready: false };
    books.set(assetId, b);
  }
  return b;
}

function markDirty(assetId: string) {
  dirty.add(assetId);
  if (!rafScheduled) {
    rafScheduled = true;
    requestAnimationFrame(flush);
  }
}
function flush() {
  rafScheduled = false;
  for (const id of dirty) {
    const v = versions.get(id);
    if (v) v[1](0);
  }
  dirty.clear();
}

// ---------- leitura reativa ----------
/** Retorna o book do asset e registra dependência reativa (re-renderiza em cada frame com mudança). */
export function useBook(assetId: string): Book {
  versionSignal(assetId)[0]();
  return bookOf(assetId);
}

export function topAsks(b: Book, n: number): Level[] {
  const arr: Level[] = [];
  for (const [price, size] of b.asks) if (size > 0) arr.push({ price, size });
  arr.sort((x, y) => x.price - y.price);
  return arr.length > n ? arr.slice(0, n) : arr;
}
export function topBids(b: Book, n: number): Level[] {
  const arr: Level[] = [];
  for (const [price, size] of b.bids) if (size > 0) arr.push({ price, size });
  arr.sort((x, y) => y.price - x.price);
  return arr.length > n ? arr.slice(0, n) : arr;
}
export const bestAsk = (b: Book) => topAsks(b, 1)[0]?.price ?? null;
export const bestBid = (b: Book) => topBids(b, 1)[0]?.price ?? null;

/** Preço médio e pior nível para gastar `usd` comprando no book atual. */
export function simulateBuy(b: Book, usd: number) {
  let left = usd, shares = 0, worst: number | null = null;
  for (const l of topAsks(b, 200)) {
    const cost = l.price * l.size;
    worst = l.price;
    if (cost >= left) {
      shares += left / l.price;
      left = 0;
      break;
    }
    shares += l.size;
    left -= cost;
  }
  return { shares, avg: shares > 0 ? (usd - left) / shares : null, worst, unfilled: left };
}
/** Valor recebido vendendo `shares` no book atual. */
export function simulateSell(b: Book, shares: number) {
  let left = shares, usd = 0, worst: number | null = null;
  for (const l of topBids(b, 200)) {
    worst = l.price;
    const take = Math.min(left, l.size);
    usd += take * l.price;
    left -= take;
    if (left <= 1e-9) break;
  }
  return { usd, worst, unfilled: left };
}

// ---------- assinatura ----------
export function subscribe(assetIds: string[]) {
  const fresh: string[] = [];
  for (const id of assetIds) {
    const c = refCount.get(id) ?? 0;
    refCount.set(id, c + 1);
    if (c === 0) fresh.push(id);
  }
  if (fresh.length && ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ operation: "subscribe", assets_ids: fresh, custom_feature_enabled: true }));
  }
  ensureSocket();
  return () => unsubscribe(assetIds);
}

function unsubscribe(assetIds: string[]) {
  const gone: string[] = [];
  for (const id of assetIds) {
    const c = (refCount.get(id) ?? 1) - 1;
    if (c <= 0) {
      refCount.delete(id);
      gone.push(id);
      books.delete(id);
    } else refCount.set(id, c);
  }
  if (gone.length && ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ operation: "unsubscribe", assets_ids: gone }));
  }
}

// ---------- socket ----------
let ws: WebSocket | null = null;
let backoff = 300;
let pingTimer: number | undefined;
let pongDeadline: number | undefined;
let pingSentAt = 0;

function ensureSocket() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (!refCount.size) return;
  connect();
}

function connect() {
  setConnState("conectando");
  const sock = new WebSocket(URL_WS);
  ws = sock;
  sock.onopen = () => {
    backoff = 300;
    setConnState("online");
    const ids = [...refCount.keys()];
    for (const id of ids) bookOf(id).ready = false;
    sock.send(JSON.stringify({ type: "market", assets_ids: ids, custom_feature_enabled: true }));
    clearInterval(pingTimer);
    pingTimer = window.setInterval(sendPing, 10_000);
    sendPing();
  };
  sock.onmessage = (ev) => {
    const data = ev.data as string;
    if (data === "PONG") {
      clearTimeout(pongDeadline);
      setPingMs(Math.round(performance.now() - pingSentAt));
      return;
    }
    if (data.charCodeAt(0) !== 123 /* { */ && data.charCodeAt(0) !== 91 /* [ */) return;
    let msg: any;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (Array.isArray(msg)) for (const m of msg) handle(m);
    else handle(msg);
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    clearInterval(pingTimer);
    clearTimeout(pongDeadline);
    setConnState("offline");
    ws = null;
    if (refCount.size) setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 5_000);
  };
  sock.onerror = () => sock.close();
}

function sendPing() {
  if (ws?.readyState !== WebSocket.OPEN) return;
  pingSentAt = performance.now();
  ws.send("PING");
  clearTimeout(pongDeadline);
  pongDeadline = window.setTimeout(() => ws?.close(), 5_000);
}

// Reconecta imediatamente ao voltar a rede/aba.
addEventListener("online", () => ws?.close());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && ws?.readyState !== WebSocket.OPEN) {
    backoff = 0;
    ensureSocket();
  }
});

function setLevels(map: Map<number, number>, levels: { price: string; size: string }[] | undefined) {
  map.clear();
  if (!levels) return;
  for (const l of levels) {
    const s = +l.size;
    if (s > 0) map.set(+l.price, s);
  }
}

// O relógio do PC raramente bate com o da Polymarket (ex.: 2 s atrasado dava "lag -2400ms").
// Estimamos o desvio pelo menor atraso bruto visto numa janela móvel: esse mínimo ≈ desvio + meia ida (ping/2).
// lag corrigido = atraso bruto − desvio estimado.
const SKEW_WINDOW_MS = 120_000;
let rawMinCur = Infinity;
let rawMinPrev = Infinity;
let windowStart = Date.now();
function lagFromRaw(raw: number): number {
  const now = Date.now();
  if (now - windowStart > SKEW_WINDOW_MS) {
    rawMinPrev = rawMinCur;
    rawMinCur = Infinity;
    windowStart = now;
  }
  if (raw < rawMinCur) rawMinCur = raw;
  const base = Math.min(rawMinCur, rawMinPrev);
  const halfPing = (pingMs() ?? 0) / 2;
  return Math.round(raw - (base - halfPing));
}

function touch(b: Book, ts: unknown) {
  b.updatedAt = performance.now();
  const t = Number(ts);
  if (t > 0) {
    b.serverTs = t;
    const raw = Date.now() - t;
    if (raw > -60_000 && raw < 60_000) setLagMs(lagFromRaw(raw));
  }
}

function handle(m: any) {
  switch (m.event_type) {
    case "book": {
      const id = String(m.asset_id);
      if (!refCount.has(id)) return;
      const b = bookOf(id);
      setLevels(b.bids, m.bids ?? m.buys);
      setLevels(b.asks, m.asks ?? m.sells);
      b.ready = true;
      touch(b, m.timestamp);
      markDirty(id);
      return;
    }
    case "price_change": {
      const changes: any[] = m.price_changes ?? m.changes ?? [];
      for (const c of changes) {
        const id = String(c.asset_id ?? m.asset_id);
        if (!refCount.has(id)) continue;
        const b = bookOf(id);
        const map = c.side === "BUY" ? b.bids : b.asks;
        const size = +c.size;
        const price = +c.price;
        if (size > 0) map.set(price, size);
        else map.delete(price);
        touch(b, m.timestamp);
        markDirty(id);
      }
      return;
    }
    case "last_trade_price": {
      const id = String(m.asset_id);
      if (!refCount.has(id)) return;
      const b = bookOf(id);
      b.lastTrade = +m.price;
      touch(b, m.timestamp);
      markDirty(id);
      return;
    }
    case "tick_size_change": {
      const id = String(m.asset_id);
      const b = bookOf(id);
      b.tick = +m.new_tick_size;
      markDirty(id);
      return;
    }
    default:
      return;
  }
}
