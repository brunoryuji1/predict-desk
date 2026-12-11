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
/** Estado da ordem (ver server/src/orders.ts). */
export type OrderState = "enviando" | "processando" | "verificando" | "enviada" | "falhou" | "travada";
export const isFinal = (s: OrderState) => s === "enviada" || s === "falhou" || s === "travada";
export type OrderResult = {
  clientId: string;
  ok: boolean;
  state: OrderState;
  sent: boolean | null; // chegou à corretora? null = não se sabe
  orderId?: string;
  status?: string;
  filledShares?: number;
  spent?: number;
  avgPrice?: number;
  limitShares?: number;
  limitPrice?: number;
  error?: string;
  code?: string;
  canRetry?: boolean;
  canRecheck?: boolean;
  canRepost?: boolean;
  steps?: { at: number; msg: string }[];
  assetId?: string;
  side?: "BUY" | "SELL";
  startedAt?: number;
  ms: number;
  timings: { path: string; ms: number }[];
  /** Onde o tempo foi no servidor (ms). */
  phases?: { prep?: number; post?: number; hold?: number; marketDelay?: number; fills?: number; via?: string };
  /** true = resultado montado no navegador (servidor da mesa não respondeu). */
  local?: boolean;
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

// ---------- ordens: acompanhamento ao vivo ----------
/** Último estado conhecido de cada ordem (clientId → resultado), vindo do WebSocket ou da resposta HTTP. */
export const [orderTracks, setOrderTracks] = createSignal<Record<string, OrderResult>>({});
const orderListeners = new Set<(o: OrderResult) => void>();
/** Avisa cada mudança de estado de uma ordem (WebSocket do servidor). */
export const onOrder = (clientId: string, fn: (o: OrderResult) => void) => {
  const l = (o: OrderResult) => o.clientId === clientId && fn(o);
  orderListeners.add(l);
  return () => void orderListeners.delete(l);
};
function gotOrder(o: OrderResult) {
  const prev = orderTracks()[o.clientId];
  // Ignora atualização mais antiga que a que já temos (resposta HTTP e WebSocket podem chegar fora de ordem).
  if (prev && isFinal(prev.state) && !isFinal(o.state) && (prev.steps?.length ?? 0) >= (o.steps?.length ?? 0)) return;
  setOrderTracks((m) => {
    const n = { ...m, [o.clientId]: o };
    const keys = Object.keys(n);
    if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete n[k];
    return n;
  });
  for (const l of orderListeners) l(o);
}
/** Ordens deste asset ainda sem confirmação (verificando / travada): enviar outra pode duplicar. */
export const unconfirmedOn = (assetId: string) =>
  Object.values(orderTracks()).filter((o) => o.assetId === assetId && (o.state === "verificando" || o.state === "travada"));

const ORDER_HTTP_MS = 30_000; // o servidor sempre responde antes (preparar 5 s + enviar 8 s + verificar 12 s)
const withAbort = (ms: number) => {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  return { signal: ac.signal, clear: () => clearTimeout(t) };
};
/** Pergunta ao servidor pelo estado de uma ordem. null = o servidor não conhece (o pedido não chegou nele). */
async function orderStatus(clientId: string): Promise<OrderResult | null> {
  const a = withAbort(4_000);
  try {
    const r = await fetch(`/api/order-status?clientId=${encodeURIComponent(clientId)}`, { headers: { "x-desk-token": TOKEN }, signal: a.signal });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return (await r.json()) as OrderResult;
  } finally {
    a.clear();
  }
}
const localResult = (clientId: string, p: Partial<OrderResult>): OrderResult => ({
  clientId,
  ok: false,
  state: "falhou",
  sent: false,
  ms: 0,
  timings: [],
  local: true,
  ...p,
});
/**
 * A resposta do POST /api/order não veio (rede local, servidor travado, tempo esgotado):
 * pergunta ao servidor pelo clientId. Nunca deixa o clique sem resultado.
 */
async function orderFallback(clientId: string, err: unknown): Promise<OrderResult> {
  const why = (err as Error)?.name === "AbortError" ? "sem resposta do servidor da mesa em 30 s" : String((err as Error)?.message ?? err);
  for (let i = 0; i < 3; i++) {
    try {
      const st = await orderStatus(clientId);
      if (!st)
        return localResult(clientId, {
          code: "NOT_RECEIVED",
          error: `O pedido não chegou ao servidor da mesa (${why}). Nada foi enviado à corretora.`,
          canRetry: true,
        });
      return st;
    } catch {
      await new Promise((r) => setTimeout(r, 1_000));
    }
  }
  return localResult(clientId, {
    state: "travada",
    sent: null,
    code: "DESK_DOWN",
    error: `O servidor da mesa não responde (${why}). Não dá para saber se a ordem saiu: verifique de novo quando ele voltar.`,
    canRecheck: true,
  });
}
async function orderCall(path: string, body: unknown, clientId: string): Promise<OrderResult> {
  const a = withAbort(ORDER_HTTP_MS);
  let r: OrderResult;
  try {
    r = await req<OrderResult>(path, { method: "POST", body: JSON.stringify(body), signal: a.signal });
  } catch (e) {
    r = await orderFallback(clientId, e);
  } finally {
    a.clear();
  }
  // Servidor antigo (sem `state`): deduz do ok.
  if (!r.state) r = { ...r, clientId, state: r.ok ? "enviada" : "falhou", sent: r.ok ? true : null };
  gotOrder(r);
  return r;
}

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
  }) => orderCall(`/api/order`, o, o.clientId),
  /** Ordem travada: pergunta de novo à corretora (via servidor). */
  recheckOrder: async (clientId: string): Promise<OrderResult> => {
    const known = orderTracks()[clientId];
    if (known?.local) {
      // O servidor não respondia: primeiro descobre se ele recebeu o pedido.
      const st = await orderStatus(clientId).catch(() => undefined);
      if (st === undefined) return orderFallback(clientId, new Error("servidor da mesa fora do ar"));
      if (st === null) {
        const r = localResult(clientId, { code: "NOT_RECEIVED", error: "O servidor da mesa não recebeu esse pedido. Nada foi enviado à corretora.", canRetry: true });
        gotOrder(r);
        return r;
      }
      if (st.state !== "travada") return gotOrder(st), st;
    }
    return orderCall(`/api/order/recheck`, { clientId }, clientId);
  },
  /** Ordem travada: reenvia a mesma ordem assinada (não duplica). */
  repostOrder: (clientId: string) => orderCall(`/api/order/repost`, { clientId }, clientId),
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
    else if (type === "order") gotOrder(data as OrderResult);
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
