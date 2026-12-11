// Top holders por outcome + totais de custo, com cache curto para não martelar a Data API.
//
// Regras de confiança:
// - Custo (USD) = quanto o holder apostou nas shares que ainda tem (entryCostUsdc da Data API; se faltar,
//   shares × preço médio). Sem dado confiável → null (nunca 0). Odd média = shares / custo.
// - P/L ALL = P/L de todo o histórico do perfil (gráfico "Profit/Loss · ALL" da Polymarket), não o desta partida.
// - "Top N" e "Total geral" somam só custos conhecidos; se algum faltar (ou a lista foi truncada) → *Partial = true.
// - O "Total geral" e a "última compra" rodam isolados: falha neles não derruba o Top N.
import { publicClient } from "./poly";
import { log } from "./log";

export type LastBuy = { ts: number; price: number; size: number };

export type DeskHolder = {
  wallet: string;
  name: string;
  /** Shares ainda em posição. */
  amount: number;
  /** Preço médio de entrada (0..1) ou null se ausente/inválido. */
  avgPrice: number | null;
  /** Custo em USD das shares ainda em posição (amount × avgPrice) ou null. */
  cost: number | null;
  /** Odd decimal média (1 / avgPrice) ou null. */
  odd: number | null;
  /** Valor atual em USD (informativo). */
  value: number | null;
  /** P/L de todo o histórico do perfil (trade_pnl de /v2/user-stats) ou null se indisponível. */
  pnl: number | null;
  /** Última compra deste outcome neste mercado, ou null se desconhecida. */
  lastBuy: LastBuy | null;
};

export type HolderGroup = {
  top: DeskHolder[];
  /** Soma dos custos conhecidos do Top N; null se nenhum custo é conhecido. */
  topTotal: number | null;
  /** true se algum custo do Top N está ausente. */
  topPartial: boolean;
  /** Soma dos custos de todos os holders; null se o cálculo falhou. */
  total: number | null;
  /** true se algum custo faltou ou a lista de holders foi truncada. */
  totalPartial: boolean;
  /** Quantos holders entraram no total (diagnóstico). */
  totalCount: number;
};

export type HoldersResult = Record<string, HolderGroup>;

const TTL = 5_000;
const PAGE = 100; // máximo aceito pela API com includePnl
const MAX_PAGES = 10; // até ~1000 holders por outcome; além disso o total vira "parcial"
const LASTBUY_TTL = 30_000;
const LASTBUY_WAIT = 1_500; // quanto o Top N espera pela última compra antes de responder sem ela

type RawHolder = {
  wallet: unknown;
  name?: string | null;
  pseudonym?: string | null;
  amount: unknown;
  avgPrice?: unknown;
  entryCostUsdc?: unknown;
  currentValue?: unknown;
  totalPnl?: unknown;
};

const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

function costOf(h: RawHolder): { amount: number; avgPrice: number | null; cost: number | null } {
  const amount = num(h.amount) ?? 0;
  if (!(amount > 0)) return { amount, avgPrice: null, cost: null };
  // Valor apostado: entryCostUsdc (sem taxas). Positivo e no máximo $1 por share; senão é sentinela de dado ausente.
  const entry = num(h.entryCostUsdc);
  const avg = num(h.avgPrice);
  const cost =
    entry != null && entry > 0 && entry <= amount + 1e-4 ? entry : avg != null && avg > 0 && avg < 1 ? amount * avg : null;
  return { amount, avgPrice: cost != null ? cost / amount : null, cost };
}

// ---------- P/L ALL do perfil (cache por wallet, compartilhado entre mercados) ----------

const PNL_TTL = 5 * 60_000;
const PNL_RETRY = 30_000;
const PNL_WAIT = 1_500;
const pnlCache = new Map<string, { until: number; value: number | null; p?: Promise<number | null> }>();

async function fetchPnlAll(wallet: string): Promise<number | null> {
  const r = await fetch(`https://data-api.polymarket.com/v2/user-stats?user=${wallet}`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  if (!r.ok) throw new Error(`user-stats ${r.status}`);
  const d = (await r.json())?.data;
  if (String(d?.proxy_wallet ?? "").toLowerCase() !== wallet.toLowerCase()) return null;
  // trade_pnl é o total do gráfico Profit/Loss (ALL) do perfil.
  return num(d?.all_time_pnl?.trade_pnl);
}

function pnlAllFor(wallet: string): Promise<number | null> {
  const key = wallet.toLowerCase();
  const hit = pnlCache.get(key);
  if (hit && Date.now() < hit.until) return Promise.resolve(hit.value);
  if (hit?.p) return hit.p;
  const p = fetchPnlAll(key)
    .catch((e) => {
      log.warn(`holders: P/L ALL falhou ${key.slice(0, 10)}: ${(e as Error)?.message ?? e}`);
      return hit?.value ?? null; // mantém o último valor bom
    })
    .then((value) => {
      pnlCache.set(key, { until: Date.now() + (value == null ? PNL_RETRY : PNL_TTL), value });
      return value;
    });
  pnlCache.set(key, { until: 0, value: hit?.value ?? null, p });
  return p;
}

// ---------- última compra (cache por wallet+conditionId) ----------

const buyCache = new Map<string, { at: number; byAsset: Map<string, LastBuy> | null; p?: Promise<Map<string, LastBuy> | null> }>();

async function fetchBuys(wallet: string, conditionId: string): Promise<Map<string, LastBuy>> {
  // takerOnly:false para incluir compras como maker (ordens limitadas preenchidas);
  // window:'full' para não perder compras fora do feed recente. Mais recentes primeiro.
  const page = await publicClient
    .listTrades({ user: wallet, conditionId, side: "BUY" as never, takerOnly: false, window: "full", pageSize: 50 })
    .firstPage();
  const byAsset = new Map<string, LastBuy>();
  for (const t of page.items) {
    const asset = String(t.assetId);
    const ts = Number(t.timestamp);
    const price = num(t.price);
    if (String(t.side).toUpperCase() !== "BUY" || price == null || !Number.isFinite(ts)) continue;
    const cur = byAsset.get(asset);
    if (!cur || ts > cur.ts) byAsset.set(asset, { ts, price, size: num(t.size) ?? 0 });
  }
  return byAsset;
}

/** Resolve a última compra; null se falhar. Mantém o resultado anterior enquanto atualiza. */
function lastBuysFor(wallet: string, conditionId: string): Promise<Map<string, LastBuy> | null> {
  const key = `${wallet}:${conditionId}`;
  const hit = buyCache.get(key);
  if (hit && hit.byAsset && Date.now() - hit.at < LASTBUY_TTL) return Promise.resolve(hit.byAsset);
  if (hit?.p) return hit.p;
  const p = fetchBuys(wallet, conditionId)
    .then((byAsset) => {
      buyCache.set(key, { at: Date.now(), byAsset });
      return byAsset;
    })
    .catch((e) => {
      log.warn(`holders: última compra falhou ${wallet.slice(0, 10)}: ${(e as Error)?.message ?? e}`);
      // Guarda o último valor bom (se houver) e tenta de novo na próxima atualização.
      buyCache.set(key, { at: 0, byAsset: hit?.byAsset ?? null });
      return hit?.byAsset ?? null;
    });
  buyCache.set(key, { at: hit?.at ?? 0, byAsset: hit?.byAsset ?? null, p });
  return p;
}

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p, new Promise<T>((r) => setTimeout(() => r(fallback), ms))]);

// Limpeza simples para o cache não crescer sem limite.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buyCache) if (!v.p && now - v.at > 10 * LASTBUY_TTL) buyCache.delete(k);
  for (const [k, v] of pnlCache) if (!v.p && now > v.until + PNL_TTL) pnlCache.delete(k);
  for (const [k, v] of totalCache) if (now - v.at > 10 * TOTAL_TTL) totalCache.delete(k);
}, 60_000).unref?.();

// ---------- carga principal ----------

const TOTAL_TTL = 30_000;
type TotalCacheEntry = { at: number; byAsset: Record<string, Pick<HolderGroup, "total" | "totalPartial" | "totalCount">> };
const totalCache = new Map<string, TotalCacheEntry>();

type Acc = { sum: number; known: number; missing: number; count: number };

async function load(conditionId: string, limit: number): Promise<HoldersResult> {
  const pag = publicClient.listMarketHolders({ conditionIds: [conditionId], pageSize: PAGE, includePnl: true });
  // A 1ª página é obrigatória (é dela que sai o Top N). Se falhar, propaga.
  const first = await pag.firstPage();

  const out: HoldersResult = {};
  const acc = new Map<string, Acc>();
  const addToTotal = (assetId: string, holders: RawHolder[]) => {
    const a = acc.get(assetId) ?? { sum: 0, known: 0, missing: 0, count: 0 };
    for (const h of holders) {
      const { cost } = costOf(h);
      a.count++;
      if (cost == null) a.missing++;
      else {
        a.sum += cost;
        a.known++;
      }
    }
    acc.set(assetId, a);
  };

  const buyJobs: Promise<unknown>[] = [];
  for (const group of first.items) {
    const assetId = String(group.assetId);
    const holders = group.holders as unknown as RawHolder[];
    addToTotal(assetId, holders);
    const top: DeskHolder[] = holders.slice(0, limit).map((h) => {
      const wallet = String(h.wallet);
      const { amount, avgPrice, cost } = costOf(h);
      const row: DeskHolder = {
        wallet,
        name: h.name || h.pseudonym || `${wallet.slice(0, 8)}…`,
        amount,
        avgPrice,
        cost,
        odd: avgPrice != null ? 1 / avgPrice : null,
        value: num(h.currentValue),
        pnl: pnlCache.get(wallet.toLowerCase())?.value ?? null,
        lastBuy: null,
      };
      buyJobs.push(
        withTimeout(pnlAllFor(wallet), PNL_WAIT, null).then((v) => {
          if (v != null) row.pnl = v;
        }),
      );
      buyJobs.push(
        withTimeout(lastBuysFor(wallet, conditionId), LASTBUY_WAIT, null).then((m) => {
          row.lastBuy = m?.get(assetId) ?? null;
        }),
      );
      return row;
    });
    const known = top.filter((h) => h.cost != null);
    out[assetId] = {
      top,
      topTotal: known.length ? known.reduce((s, h) => s + h.cost!, 0) : top.length ? null : 0,
      topPartial: known.length < top.length,
      total: null,
      totalPartial: true,
      totalCount: 0,
    };
  }

  // Total geral: páginas seguintes, isolado do Top N. Muda devagar: reaproveita por TOTAL_TTL
  // (o Top 6 continua atualizando a cada poucos segundos sem repaginar centenas de holders).
  const totalJob = (async () => {
    const hit = totalCache.get(conditionId);
    if (hit && Date.now() - hit.at < TOTAL_TTL) {
      for (const [assetId, g] of Object.entries(out)) Object.assign(g, hit.byAsset[assetId] ?? {});
      return;
    }
    try {
      let cursor = first.nextCursor;
      let pages = 1;
      while (cursor && pages < MAX_PAGES) {
        const page = await pag.from(cursor).firstPage();
        for (const group of page.items) addToTotal(String(group.assetId), group.holders as unknown as RawHolder[]);
        cursor = page.nextCursor;
        pages++;
      }
      const capped = !!cursor;
      for (const [assetId, g] of Object.entries(out)) {
        const a = acc.get(assetId);
        if (!a) continue;
        g.totalCount = a.count;
        g.total = a.known ? a.sum : a.count ? null : 0;
        g.totalPartial = capped || a.missing > 0;
      }
      const byAsset: TotalCacheEntry["byAsset"] = {};
      for (const [assetId, g] of Object.entries(out)) byAsset[assetId] = { total: g.total, totalPartial: g.totalPartial, totalCount: g.totalCount };
      totalCache.set(conditionId, { at: Date.now(), byAsset });
    } catch (e) {
      log.warn(`holders: total geral falhou ${conditionId.slice(0, 10)}: ${(e as Error)?.message ?? e}`);
      for (const g of Object.values(out)) {
        g.total = null;
        g.totalPartial = true;
      }
    }
  })();

  await Promise.all([totalJob, ...buyJobs]);
  return out;
}

const cache = new Map<string, { at: number; data: HoldersResult; p?: Promise<HoldersResult> }>();

export async function getHolders(conditionId: string, limit = 6): Promise<HoldersResult> {
  const key = `${conditionId}:${limit}`;
  const hit = cache.get(key);
  if (hit && hit.at && Date.now() - hit.at < TTL) return hit.data;
  if (hit?.p) return hit.p;
  const p = load(conditionId, limit);
  cache.set(key, { at: hit?.at ?? 0, data: hit?.data ?? {}, p });
  try {
    const data = await p;
    cache.set(key, { at: Date.now(), data });
    return data;
  } catch (e) {
    if (hit?.at) {
      cache.set(key, { at: hit.at, data: hit.data });
      return hit.data;
    }
    cache.delete(key);
    throw e;
  }
}
