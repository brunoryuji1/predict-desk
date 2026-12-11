// Descoberta de partidas de e-sports (Dota 2, CS2…) via Gamma API.
// Tudo fica em memória e é servido instantaneamente; a atualização roda em segundo plano.
import { log } from "./log";

const GAMMA = "https://gamma-api.polymarket.com";

export type DeskMarket = {
  id: string;
  conditionId: string;
  question: string;
  group: string; // rótulo PT: "Vencedor da série", "Mapa 2", "Total de mapas 2,5", "Handicap X −1,5"
  type: string; // sportsMarketType: moneyline, child_moneyline, totals…
  outcomes: string[];
  assetIds: string[]; // um por outcome (tokenId v1 ou positionId v2)
  tickSize: number;
  minSize: number; // mínimo de shares por ordem limite (orderMinSize; hoje 5 em todos)
  negRisk: boolean;
  delaySec: number; // atraso obrigatório da Polymarket antes de casar ordens a mercado (mercados ao vivo; secondsDelay)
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
// Só Dota 2 (padrão) e CS2 (opcional na interface). LoL/Valorant ficam fora do catálogo.
export const WANTED = new Set(["dota2", "cs2"]);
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
    minSize: Number(m.orderMinSize) > 0 ? Number(m.orderMinSize) : 5,
    negRisk: !!m.negRisk,
    delaySec: Number(m.secondsDelay) > 0 ? Number(m.secondsDelay) : 0,
    acceptingOrders: m.acceptingOrders !== false,
    closed: !!m.closed,
    version,
    line: m.line != null ? Number(m.line) : undefined,
  };
}

const MATCH_TYPES = new Set(["moneyline", "child_moneyline"]);
/** Só partidas: descarta mercados de "futuros"/curiosidade (ex.: "Will Faker win MVP in 2026?"). */
const isMatch = (e: DeskEvent) => e.markets.some((m) => MATCH_TYPES.has(m.type));

const fLine = (v: number) => String(Math.abs(v)).replace(".", ",");
const mapNumber = (m: DeskMarket) => Number(/(?:map|game|mapa|jogo)\s*(\d+)/i.exec(m.group || m.question)?.[1] ?? 99);

type Ranked = { m: DeskMarket; rank: number };
/**
 * Catálogo do Bruno: vencedor da série, vencedores de mapa disponíveis, total de mapas 2,5 e handicaps.
 * Devolve o mercado com rótulo em português e chave de ordenação, ou null para descartar
 * (kills, roshan, rampage, par/ímpar, futuros…). Outcomes/assetIds não são reordenados.
 */
function classify(m: DeskMarket): Ranked | null {
  switch (m.type) {
    case "moneyline":
      return { m: { ...m, group: "Vencedor da série" }, rank: 0 };
    case "child_moneyline": {
      const n = mapNumber(m);
      return { m: { ...m, group: n < 99 ? `Mapa ${n}` : m.group }, rank: 100 + n };
    }
    case "totals":
      // Só "O/U 2.5 Games" (total de mapas). Outros totais ficam fora.
      if (m.line !== 2.5) return null;
      return { m: { ...m, group: "Total de mapas 2,5" }, rank: 300 };
    case "map_handicap":
    case "spreads": {
      // Gamma: line -1.5 = handicap do 1º outcome (outcomes[0] −1,5 / outcomes[1] +1,5).
      if (m.line == null || !Number.isFinite(m.line)) return null;
      const sign = m.line < 0 ? "−" : "+";
      return { m: { ...m, group: `Handicap ${m.outcomes[0]} ${sign}${fLine(m.line)}` }, rank: 400 + Math.abs(m.line) };
    }
    default:
      return null;
  }
}

function normalizeEvent(e: any, sport: SportInfo): DeskEvent {
  const markets = (e.markets ?? [])
    .map(normalizeMarket)
    .filter((m: DeskMarket | null): m is DeskMarket => !!m && !m.closed && m.acceptingOrders)
    .map(classify)
    .filter((x: Ranked | null): x is Ranked => !!x)
    .sort((a: Ranked, b: Ranked) => a.rank - b.rank || a.m.group.localeCompare(b.m.group, "pt"))
    .map((x: Ranked) => x.m);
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

// A Gamma devolve no máximo 100 eventos por página (mesmo pedindo mais) e mistura muitas partidas já
// encerradas (ended=true, closed=false). Sem paginar, partidas novas ficavam fora: no CS2 faltavam 60 de 78.
const PAGE = 100;
const MAX_PAGES = 30;
async function fetchAllPages(base: string): Promise<any[]> {
  const out: any[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await getJson(`${base}&limit=${PAGE}&offset=${page * PAGE}`);
    if (!Array.isArray(r)) throw new Error(`resposta inesperada ${base}`);
    out.push(...r);
    if (r.length < PAGE) return out;
  }
  log.warn(`Gamma: limite de ${MAX_PAGES} páginas atingido em ${base}`);
  return out;
}

/** Lança erro se alguma página falhar: quem chama mantém a lista anterior em vez de "sumir" partidas. */
async function fetchSportEvents(s: SportInfo): Promise<DeskEvent[]> {
  const bases = ["v1", "v2"].map((v) => `${GAMMA}/events?tag_id=${s.tagId}&closed=false&active=true&version=${v}`);
  const pages = await Promise.all(bases.map(fetchAllPages));
  const out = new Map<string, DeskEvent>();
  for (const list of pages) {
    for (const e of list) {
      if (e.ended || e.closed) continue;
      const ev = normalizeEvent(e, s);
      if (ev.markets.length && isMatch(ev)) out.set(ev.id, ev);
    }
  }
  return [...out.values()];
}

export async function refreshEvents(): Promise<void> {
  try {
    const sports = await loadSports();
    // Se um esporte falhar, mantém as partidas anteriores dele (as dos outros esportes atualizam normalmente).
    const results = await Promise.allSettled(sports.map(fetchSportEvents));
    const all = results.flatMap((r, i) => {
      if (r.status === "fulfilled") return r.value;
      log.warn(`Falha ao atualizar ${sports[i].name}: ${String(r.reason)}`);
      return [...events.values()].filter((e) => e.sport === sports[i].sport);
    });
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

const startMs = (e: DeskEvent) => {
  const t = e.startTime ? Date.parse(e.startTime) : NaN;
  return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
};
/** Ao vivo primeiro; depois por horário de início. Encerradas ficam fora. */
export function listEvents(): DeskEvent[] {
  return [...events.values()]
    .filter((e) => !e.ended)
    .sort((a, b) => (a.live !== b.live ? (a.live ? -1 : 1) : startMs(a) - startMs(b)));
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
