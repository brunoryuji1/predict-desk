// Comunicação com o servidor local: REST para ordens, WebSocket para estado (partidas, conta, fills).
import { createSignal } from "solid-js";
import { createStore, reconcile } from "solid-js/store";

export type DeskMarket = {
  id: string;
  conditionId: string;
  question: string;
  group: string;
  type: string;
  outcomes: string[];
  assetIds: string[];
  tickSize: number;
  minSize: number;
  negRisk: boolean;
  acceptingOrders: boolean;
  version: string;
  line?: number;
};
export type DeskEvent = {
  id: string;
  slug: string;
  title: string;
  sport: string;
  league: string;
  startTime: string | null;
  live: boolean;
  ended: boolean;
  score: string | null;
  period: string | null;
  teams: { name: string; logo?: string; color?: string; abbreviation?: string }[];
  markets: DeskMarket[];
};
export type DeskPosition = {
  assetId: string;
  conditionId: string;
  title: string;
  outcome: string;
  size: number;
  avgPrice: number;
  cost: number;
  currentPrice: number;
  value: number;
  pnl: number;
  redeemable: boolean;
  eventSlug?: string;
  lastAt?: number;
};
/** /api/history: compras, vendas e resgates dos últimos N dias (agregados por dia em history.ts). */
export type HistoryTrade = { time: number; conditionId: string; assetId: string; outcome: string; title: string; side: "BUY" | "SELL"; shares: number; price: number; cost: number; fee: number };
export type HistoryRedeem = { time: number; conditionId: string; outcome: string; amount: number };
export type History = { since: number; trades: HistoryTrade[]; redeems: HistoryRedeem[]; truncated: boolean };
export type Account = { cash: number; portfolio: number; positions: DeskPosition[]; updatedAt: number };
export type Status = {
  authenticated: boolean;
  error: string | null;
  wallet: string | null;
  tradingEnabled: boolean;
  maxOrderUsd: number;
  clobRttMs: number;
  userStream: boolean;
};
export type OpenOrder = {
  id: string;
  assetId: string;
  conditionId: string;
  side: string;
  price: number;
  size: number;
  matched: number;
  remaining: number;
  createdAt: string;
};
/** Resposta de /api/holders, por assetId: Top N + totais de custo. */
export type HolderGroup = {
  top: Holder[];
  topTotal: number | null;
  topPartial: boolean;
  total: number | null;
  totalPartial: boolean;
  totalCount?: number;
};
export type Holder = { wallet: string; name: string; amount: number; avgPrice: number | null; cost: number | null; odd: number | null; value: number | null; pnl: number | null; lastBuy: { ts: number; price: number; size: number } | null };
export type OrderResult = {
  clientId: string;
  ok: boolean;
  orderId?: string;
  status?: string;
  filledShares?: number;
  spent?: number;
  avgPrice?: number;
  limitShares?: number;
  limitPrice?: number;
  error?: string;
  code?: string;
  ms: number;
  timings: { path: string; ms: number }[];
};

const TOKEN = document.querySelector<HTMLMetaElement>('meta[name="desk-token"]')?.content ?? "";

export const [events, setEvents] = createStore<DeskEvent[]>([]);
export const [account, setAccount] = createStore<Account>({ cash: 0, portfolio: 0, positions: [], updatedAt: 0 });
export const [openOrders, setOpenOrders] = createSignal<OpenOrder[]>([]);
export const [status, setStatus] = createSignal<Status | null>(null);
export const [serverUp, setServerUp] = createSignal(false);

type UserListener = (e: any) => void;
const userListeners = new Set<UserListener>();
export const onUserEvent = (fn: UserListener) => (userListeners.add(fn), () => userListeners.delete(fn));

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, {
    ...init,
    headers: { "content-type": "application/json", "x-desk-token": TOKEN, ...(init?.headers ?? {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((body as any).error ?? `HTTP ${r.status}`);
  return body as T;
}

export const api = {
  holders: (conditionId: string) => req<Record<string, HolderGroup>>(`/api/holders?conditionId=${conditionId}`),
  warm: (assetIds: string[]) => req(`/api/warm`, { method: "POST", body: JSON.stringify({ assetIds }) }).catch(() => {}),
  refreshAccount: () => req<Account>(`/api/account?refresh=1`).then((a) => setAccount(reconcile(a, { key: "assetId" }))),
  order: (o: {
    clientId: string;
    assetId: string;
    side: "BUY" | "SELL";
    amount?: number;
    shares?: number;
    limitPrice: number;
    orderType: "FAK" | "FOK" | "LIMIT";
  }) => req<OrderResult>(`/api/order`, { method: "POST", body: JSON.stringify(o) }),
  /** Shares que a carteira tem de verdade deste token (saldo na CLOB, não a lista de posições). */
  tokenBalance: (assetId: string) => req<{ shares: number }>(`/api/balance?assetId=${encodeURIComponent(assetId)}`).then((r) => r.shares),
  cancel: (c: { orderId?: string; assetId?: string }) =>
    req<{ canceled?: string[]; ms: number }>(`/api/cancel`, { method: "POST", body: JSON.stringify(c) }),
  /** Entradas (fills de compra) da conta nos mercados informados. */
  entries: (conditionIds: string[]) =>
    req<DeskEntry[]>(`/api/entries?side=ALL&conditionIds=${encodeURIComponent(conditionIds.join(","))}`),
  /** Histórico da conta (compras, vendas, resgates) dos últimos `days` dias. */
  history: (days: number) => req<History>(`/api/history?days=${days}`),
};

// ---------- WS do servidor local ----------
let backoff = 300;
function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws?t=${TOKEN}`);
  let ping: number | undefined;
  ws.onopen = () => {
    backoff = 300;
    setServerUp(true);
    ping = window.setInterval(() => ws.readyState === 1 && ws.send("ping"), 15_000);
  };
  ws.onmessage = (ev) => {
    if (ev.data === "pong") return;
    const { type, data } = JSON.parse(ev.data);
    if (type === "events") setEvents(reconcile(data as DeskEvent[], { key: "id" }));
    else if (type === "account") setAccount(reconcile(data as Account, { key: "assetId" }));
    else if (type === "status") setStatus(data as Status);
    else if (type === "orders") setOpenOrders(data as OpenOrder[]);
    else if (type === "user") for (const l of userListeners) l(data);
    else if (type === "entries-changed") bumpEntries();
  };
  ws.onclose = () => {
    clearInterval(ping);
    setServerUp(false);
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 5_000);
  };
}
connect();

// ---------- entradas por partida ----------
export type DeskEntry = {
  id: string;
  time: number; // epoch ms
  conditionId: string;
  assetId: string;
  outcome: string;
  title: string;
  group?: string;
  side: "BUY" | "SELL";
  shares: number;
  price: number; // preço médio (0–1); odd = 1/price
  cost: number; // USD apostado (shares × preço), sem a taxa
  fee?: number; // taxa de taker paga por cima (USD)
  feeBps?: number;
  txHash: string;
  source: "activity" | "clob";
  orderId?: string; // ordem da CLOB que gerou o fill
  lastTime?: number; // linha agrupada (vários fills da mesma ordem): horário do último fill
  fills?: number; // quantos fills a linha junta
};
/** Incrementa quando o servidor avisa de um fill novo ("entries-changed"): quem mostra entradas recarrega. */
export const [entriesVersion, setEntriesVersion] = createSignal(0);
function bumpEntries() {
  setEntriesVersion((v) => v + 1);
}
