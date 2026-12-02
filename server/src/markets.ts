// Descoberta de partidas de e-sports (Dota 2, CS2…) via Gamma API.
// Tudo fica em memória e é servido instantaneamente; a atualização roda em segundo plano.
import { log } from "./log";

const GAMMA = "https://gamma-api.polymarket.com";

export type DeskMarket = {
  id: string;
  conditionId: string;
  question: string;
  group: string; // ex.: "Match Winner", "Game 2 Winner"
  type: string; // sportsMarketType: moneyline, child_moneyline, totals…
  outcomes: string[];
  assetIds: string[]; // um por outcome (tokenId v1 ou positionId v2)
  tickSize: number;
  negRisk: boolean;
  acceptingOrders: boolean;
  closed: boolean;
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

type SportInfo = { sport: string; name: string; tagId: string; seriesId?: string };

let sportsCache: { at: number; list: SportInfo[] } | null = null;
let events = new Map<string, DeskEvent>();
let lastHash = "";
const listeners = new Set<(evts: DeskEvent[]) => void>();

// Códigos exatos da Gamma (/sports). Regex por nome pegava futebol ("League One") e críquete ("CSA T20").
export const WANTED = new Set(["dota2", "cs2", "lol", "val"]);
const ESPORTS_TAG = "64";

function parseJsonArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { keepalive: true, headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

async function loadSports(): Promise<SportInfo[]> {
  if (sportsCache && Date.now() - sportsCache.at < 3_600_000) return sportsCache.list;
  const raw: any[] = await getJson(`${GAMMA}/sports`);
  const list: SportInfo[] = raw
    .filter((s) => WANTED.has(String(s.sport)) && String(s.tags ?? "").split(",").includes(ESPORTS_TAG))
    .map((s) => ({
      sport: String(s.sport),
      name: String(s.name),
      tagId: String(s.primaryTagId ?? String(s.tags ?? "").split(",").pop()),
      seriesId: s.series ? String(s.series) : undefined,
    }));
  sportsCache = { at: Date.now(), list };
  log.info(`Esportes encontrados: ${list.map((s) => `${s.name}(tag ${s.tagId})`).join(", ")}`);
  return list;
}

function normalizeMarket(m: any): DeskMarket | null {
  const version = String(m.version ?? "v1");
  const assetIds = version === "v2" ? parseJsonArray(m.positionIds) : parseJsonArray(m.clobTokenIds);
  const outcomes = parseJsonArray(m.outcomes);
  if (assetIds.length < 2 || outcomes.length !== assetIds.length) return null;
  return {
    id: String(m.id),
    conditionId: String(m.conditionId),
    question: String(m.question ?? ""),
    group: String(m.groupItemTitle ?? m.question ?? ""),
    type: String(m.sportsMarketType ?? ""),
    outcomes,
    assetIds,
    tickSize: Number(m.orderPriceMinTickSize ?? 0.01),
    negRisk: !!m.negRisk,
    acceptingOrders: m.acceptingOrders !== false,
    closed: !!m.closed,
    version,
    line: m.line != null ? Number(m.line) : undefined,
  };
}

const MATCH_TYPES = new Set(["moneyline", "child_moneyline"]);
/** Só partidas: descarta mercados de "futuros"/curiosidade (ex.: "Will Faker win MVP in 2026?"). */
const isMatch = (e: DeskEvent) => e.teams.length >= 2 || e.markets.some((m) => MATCH_TYPES.has(m.type));

const TYPE_ORDER: Record<string, number> = { moneyline: 0, child_moneyline: 1, totals: 2, spreads: 3 };

function normalizeEvent(e: any, sport: SportInfo): DeskEvent {
  const markets = (e.markets ?? [])
    .map(normalizeMarket)
    .filter((m: DeskMarket | null): m is DeskMarket => !!m && !m.closed)
    .sort(
      (a: DeskMarket, b: DeskMarket) =>
        (TYPE_ORDER[a.type] ?? 9) - (TYPE_ORDER[b.type] ?? 9) || a.group.localeCompare(b.group, "pt", { numeric: true }),
    );
  return {
    id: String(e.id),
    slug: String(e.slug),
    title: String(e.title ?? ""),
    sport: sport.sport,
    league: String(e.eventMetadata?.league ?? e.eventMetadata?.tournament ?? e.series?.[0]?.title ?? ""),
    startTime: e.startTime ?? e.gameStartTime ?? e.startDate ?? null,
    live: !!e.live,
    ended: !!e.ended,
    score: e.score ?? null,
    period: e.period ?? null,
    teams: (e.teams ?? []).map((t: any) => ({
      name: String(t.name ?? ""),
      logo: t.logo ?? undefined,
      color: t.color ?? undefined,
      abbreviation: t.abbreviation ?? undefined,
    })),
    markets,
  };
}

async function fetchSportEvents(s: SportInfo): Promise<DeskEvent[]> {
  const urls = ["v1", "v2"].map(
    (v) => `${GAMMA}/events?tag_id=${s.tagId}&closed=false&active=true&limit=200&version=${v}`,
  );
  const results = await Promise.allSettled(urls.map(getJson));
  const out: DeskEvent[] = [];
  for (const r of results) {
    if (r.status !== "fulfilled" || !Array.isArray(r.value)) continue;
    for (const e of r.value) {
      if (e.ended || e.closed) continue;
      const ev = normalizeEvent(e, s);
      if (ev.markets.length && isMatch(ev)) out.push(ev);
    }
  }
  return out;
}

export async function refreshEvents(): Promise<void> {
  try {
    const sports = await loadSports();
    const all = (await Promise.all(sports.map(fetchSportEvents))).flat();
    const next = new Map<string, DeskEvent>();
    for (const e of all) next.set(e.id, e);
    events = next;
    const hash = Bun.hash(JSON.stringify(all)).toString();
    if (hash !== lastHash) {
      lastHash = hash;
      const list = listEvents();
      for (const l of listeners) l(list);
    }
  } catch (e) {
    log.warn(`Falha ao atualizar partidas: ${String(e)}`);
  }
}

export function listEvents(): DeskEvent[] {
  return [...events.values()].sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1;
    return String(a.startTime ?? "").localeCompare(String(b.startTime ?? ""));
  });
}

export function findMarketByAsset(assetId: string): DeskMarket | undefined {
  for (const e of events.values()) for (const m of e.markets) if (m.assetIds.includes(assetId)) return m;
  return undefined;
}

export function onEventsChanged(fn: (evts: DeskEvent[]) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function startEventsLoop(intervalMs = 15_000) {
  refreshEvents();
  setInterval(refreshEvents, intervalMs);
}
