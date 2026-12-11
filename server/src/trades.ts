// Entradas (fills) da própria conta, por partida.
// Fonte principal: histórico de atividade (data-api, `listActivity` tipo TRADE): já traz shares, valor e preço médio por transação.
// O data-api indexa com alguns segundos de atraso; por isso fills muito recentes vêm do CLOB (`listAccountTrades`),
// que é imediato. As duas fontes usam a mesma chave (tx + asset + shares), então a linha não duplica quando o data-api alcança.
import { describeError, getSecure } from "./poly";
import { findMarketByAsset } from "./markets";
import { log } from "./log";

export type DeskEntry = {
  id: string;
  time: number; // epoch ms
  conditionId: string;
  assetId: string;
  outcome: string;
  title: string; // título da partida/mercado (da Polymarket)
  group?: string; // nome curto do mercado na mesa (ex.: "Vencedor", "Mapa 1")
  side: "BUY" | "SELL";
  shares: number;
  price: number; // preço médio pago (0–1); odd = 1/price
  cost: number; // USD apostado = shares × preço (o mesmo "Traded" da Polymarket), sem a taxa
  fee?: number; // taxa de taker paga por cima do valor apostado (USD), quando houver
  feeBps?: number; // taxa (bps) quando o CLOB informa
  txHash: string;
  source: "activity" | "clob";
  /** Ordem da CLOB que gerou este fill: fills parciais da mesma ordem limite viram uma linha só na mesa. */
  orderId?: string;
};

const num = (v: unknown) => (v == null || v === "" ? 0 : Number(v));
const keyOf = (tx: string, assetId: string, shares: number) => `${tx}:${assetId}:${shares.toFixed(6)}`;
/**
 * A Polymarket pode liquidar várias ordens suas na MESMA transação (ex.: duas compras de $10 no mesmo preço):
 * tx + asset + shares ficam idênticos. Numera as repetições (":0", ":1"…) para cada fill virar uma linha.
 * As duas fontes numeram do mesmo jeito, então a 2ª compra do CLOB casa com a 2ª do histórico.
 */
function numberRepeats(list: DeskEntry[]): DeskEntry[] {
  const seen = new Map<string, number>();
  for (const e of list) {
    const n = seen.get(e.id) ?? 0;
    seen.set(e.id, n + 1);
    e.id = `${e.id}:${n}`;
  }
  return list;
}

const CACHE_MS = 8_000;
const RECENT_WINDOW_S = 15 * 60; // fills do CLOB considerados "recentes" (podem ainda não estar no data-api)
const MAX_PAGES = 10;

type CacheItem = { at: number; data: DeskEntry[]; inflight?: Promise<DeskEntry[]> };
const cache = new Map<string, CacheItem>();
let generation = 0; // invalida o cache a cada fill reportado pelo canal "user"

// O data-api aceita no máximo 20 conditionIds por consulta.
const ACTIVITY_CHUNK = 20;
async function fromActivity(conditionIds: string[]): Promise<DeskEntry[]> {
  const chunks: string[][] = [];
  for (let i = 0; i < conditionIds.length; i += ACTIVITY_CHUNK) chunks.push(conditionIds.slice(i, i + ACTIVITY_CHUNK));
  return (await Promise.all(chunks.map(fromActivityChunk))).flat();
}

async function fromActivityChunk(conditionIds: string[]): Promise<DeskEntry[]> {
  const c = getSecure();
  const out: DeskEntry[] = [];
  let pages = 0;
  for await (const page of c.listActivity({ conditionId: conditionIds, type: ["TRADE"], pageSize: 500 } as any)) {
    for (const a of page.items as any[]) {
      if (a.type !== "TRADE" || a.isCombo) continue;
      const shares = num(a.shares);
      const assetId = String(a.assetId ?? a.tokenId);
      const tx = String(a.transactionHash);
      // "amount" do histórico inclui a taxa de taker (ex.: aposta $5,00 + $0,17 de taxa = 5,17).
      // A Polymarket mostra como apostado shares × preço; a taxa fica à parte.
      const amount = num(a.amount);
      const stake = shares * num(a.price);
      const fee = amount - stake > 0.005 ? amount - stake : 0;
      out.push({
        id: keyOf(tx, assetId, shares),
        time: Number(a.timestamp),
        conditionId: String(a.conditionId),
        assetId,
        outcome: a.outcome ?? "",
        title: a.title ?? "",
        side: String(a.side).toUpperCase() === "SELL" ? "SELL" : "BUY",
        shares,
        price: num(a.price),
        cost: fee ? stake : amount,
        fee: fee || undefined,
        txHash: tx,
        source: "activity",
      });
    }
    if (++pages >= MAX_PAGES) break;
  }
  return out;
}

/** Fills recentes do CLOB (imediatos). Resolve a "perna" da conta: taker = ordem principal; maker = makerOrders da conta. */
export async function fromClobRecent(conditionIds: Set<string>, windowS = RECENT_WINDOW_S): Promise<DeskEntry[]> {
  const c = getSecure();
  const after = Math.floor(Date.now() / 1000) - windowS;
  const page = await c.listAccountTrades({ after: String(after) }).firstPage();
  return clobFills(page.items as any[], conditionIds);
}

/** Converte trades da CLOB nos fills da própria conta (perna taker ou makers da conta). */
function clobFills(items: any[], conditionIds: Set<string>): DeskEntry[] {
  const c = getSecure();
  const myKey = (c as any).credentials?.key as string | undefined;
  const myWallet = String(c.account.wallet).toLowerCase();
  const out: DeskEntry[] = [];
  for (const t of items) {
    const cid = String(t.conditionId ?? t.market);
    if (!conditionIds.has(cid)) continue;
    const tx = String(t.transactionHash ?? t.id);
    const time = Date.parse(t.matchedAt ?? t.updatedAt) || Date.now();
    const status = String(t.status ?? "");
    if (/FAILED/i.test(status)) continue;
    if (String(t.traderSide).toUpperCase() === "TAKER") {
      const assetId = String(t.assetId ?? t.tokenId);
      const shares = num(t.size);
      // Preço médio real: makers no mesmo asset executam ao preço deles; no asset oposto (mint/merge) a 1 − preço.
      let w = 0, px = 0;
      for (const m of t.makerOrders ?? []) {
        const amt = num(m.matchedAmount);
        const p = String(m.assetId ?? m.tokenId) === assetId ? num(m.price) : 1 - num(m.price);
        w += amt;
        px += amt * p;
      }
      const price = w > 0 ? px / w : num(t.price);
      out.push({
        id: keyOf(tx, assetId, shares),
        time,
        conditionId: cid,
        assetId,
        outcome: t.outcome ?? "",
        title: "",
        side: String(t.side).toUpperCase() === "SELL" ? "SELL" : "BUY",
        shares,
        price,
        cost: shares * price,
        feeBps: t.feeRateBps != null ? num(t.feeRateBps) : undefined,
        txHash: tx,
        source: "clob",
        orderId: t.takerOrderId ? String(t.takerOrderId) : undefined,
      });
    } else {
      for (const m of t.makerOrders ?? []) {
        const mine = (myKey && m.owner === myKey) || String(m.makerAddress ?? "").toLowerCase() === myWallet;
        if (!mine) continue;
        const assetId = String(m.assetId ?? m.tokenId);
        const shares = num(m.matchedAmount);
        const price = num(m.price);
        out.push({
          id: keyOf(tx, assetId, shares),
          time,
          conditionId: cid,
          assetId,
          outcome: m.outcome ?? "",
          title: "",
          side: String(m.side).toUpperCase() === "SELL" ? "SELL" : "BUY",
          shares,
          price,
          cost: shares * price,
          feeBps: m.feeRateBps != null ? num(m.feeRateBps) : undefined,
          txHash: tx,
          source: "clob",
          orderId: m.orderId ? String(m.orderId) : undefined,
        });
      }
    }
  }
  return out;
}

// ---------- ordem de cada fill (histórico da CLOB por mercado) ----------
// O histórico do data-api não diz de qual ordem veio cada fill. A CLOB diz (takerOrderId / makerOrders[].orderId).
// Fills antigos não mudam: o mapa por mercado é guardado e só refeito de tempos em tempos.
const ORDER_MAP_MS = 5 * 60_000;
const orderMaps = new Map<string, { at: number; map: Map<string, string[]>; inflight?: Promise<void> }>();
async function orderMapFor(cid: string): Promise<Map<string, string[]>> {
  let it = orderMaps.get(cid);
  if (it && (it.inflight || Date.now() - it.at < ORDER_MAP_MS)) {
    if (it.inflight && !it.map.size) await it.inflight;
    return it.map;
  }
  const item = it ?? { at: 0, map: new Map<string, string[]>() };
  orderMaps.set(cid, item);
  item.inflight = (async () => {
    const items: any[] = [];
    let pages = 0;
    for await (const page of getSecure().listAccountTrades({ market: cid })) {
      items.push(...(page.items as any[]));
      if (++pages >= MAX_PAGES) break;
    }
    item.map = orderIndex(clobFills(items, new Set([cid])));
    item.at = Date.now();
  })()
    .catch((e) => log.warn(`ordens dos fills (${cid.slice(0, 10)}…): ${describeError(e)}`))
    .finally(() => (item.inflight = undefined));
  await item.inflight;
  return item.map;
}
/** chave do fill (sem numeração) → orderIds na ordem em que aparecem (casa com a numeração ":0", ":1"…). */
function orderIndex(fills: DeskEntry[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const f of fills) {
    if (!f.orderId) continue;
    const l = m.get(f.id);
    l ? l.push(f.orderId) : m.set(f.id, [f.orderId]);
  }
  return m;
}
const baseKey = (id: string) => id.slice(0, id.lastIndexOf(":"));
const repeatOf = (id: string) => Number(id.slice(id.lastIndexOf(":") + 1)) || 0;

async function load(conditionIds: string[]): Promise<DeskEntry[]> {
  const set = new Set(conditionIds);
  const [act, clob, maps] = await Promise.allSettled([
    fromActivity(conditionIds),
    fromClobRecent(set),
    // Sem travar a lista: se a CLOB demorar, as linhas vêm sem agrupar e agrupam na próxima atualização.
    Promise.race([
      Promise.all(conditionIds.map(orderMapFor)),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("tempo esgotado")), 4_000)),
    ]),
  ]);
  const byId = new Map<string, DeskEntry>();
  // Sem o histórico não dá para montar a lista completa: falha (o navegador mantém a última lista boa).
  if (act.status === "rejected") {
    log.warn(`entradas (atividade): ${describeError(act.reason)}`);
    throw act.reason;
  }
  for (const e of numberRepeats(act.value)) byId.set(e.id, e);
  if (clob.status === "fulfilled") {
    for (const e of numberRepeats(clob.value)) {
      const prev = byId.get(e.id);
      if (prev) {
        if (e.feeBps != null) prev.feeBps = e.feeBps;
        if (e.orderId) prev.orderId = e.orderId;
      } else byId.set(e.id, e);
    }
  } else log.warn(`entradas (CLOB): ${describeError(clob.reason)}`);
  const list = [...byId.values()].filter((e) => set.has(e.conditionId));
  if (maps.status === "fulfilled") {
    const all = new Map<string, string[]>();
    for (const m of maps.value) for (const [k, v] of m) all.set(k, v);
    for (const e of list) if (!e.orderId) e.orderId = all.get(baseKey(e.id))?.[repeatOf(e.id)];
  }
  for (const e of list) {
    const m = findMarketByAsset(e.assetId);
    if (m) {
      e.group = m.group;
      if (!e.title) e.title = m.question;
    }
  }
  return list.sort((a, b) => b.time - a.time);
}

/** Entradas (compras e vendas) da conta nos mercados informados, mais recentes primeiro. Cache curto. */
export async function getEntries(conditionIds: string[], opts: { side?: "BUY" | "SELL" | "ALL" } = {}): Promise<DeskEntry[]> {
  const ids = [...new Set(conditionIds.filter(Boolean))].sort();
  if (!ids.length) return [];
  const key = `${generation}|${ids.join(",")}`;
  let item = cache.get(key);
  const now = Date.now();
  if (!item || (!item.inflight && now - item.at > CACHE_MS)) {
    const p = load(ids);
    item = { at: item?.at ?? 0, data: item?.data ?? [], inflight: p };
    cache.set(key, item);
    const it = item;
    p.then(
      (d) => {
        it.data = d;
        it.at = Date.now();
      },
      () => {},
    ).finally(() => (it.inflight = undefined));
  }
  const data = item.inflight ? await item.inflight : item.data;
  const side = opts.side ?? "BUY";
  return side === "ALL" ? data : data.filter((e) => e.side === side);
}

/** Chamado quando o canal "user" reporta um fill: o próximo pedido vai buscar de novo. */
export function invalidateEntries() {
  generation++;
  if (cache.size > 200) cache.clear();
  else for (const k of [...cache.keys()]) if (!k.startsWith(`${generation}|`)) cache.delete(k);
}
