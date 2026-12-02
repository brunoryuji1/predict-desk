// Saldo, posições e valor do portfólio. Atualiza em segundo plano e logo após cada fill.
import { AssetType } from "@polymarket/client";
import { fetchBalanceAllowance } from "@polymarket/client/actions";
import { getSecure } from "./poly";
import { log } from "./log";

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

export type AccountSnapshot = {
  cash: number;
  portfolio: number;
  positions: DeskPosition[];
  updatedAt: number;
};

let snapshot: AccountSnapshot = { cash: 0, portfolio: 0, positions: [], updatedAt: 0 };
const listeners = new Set<(s: AccountSnapshot) => void>();
let inflight: Promise<void> | null = null;
let pendingAgain = false;

const num = (v: unknown) => (v == null ? 0 : Number(v));

async function doRefresh() {
  const c = getSecure();
  const [bal, pf, posPage] = await Promise.allSettled([
    fetchBalanceAllowance(c, { assetType: AssetType.COLLATERAL }),
    c.fetchPortfolioValue({}),
    c.listPositions({ pageSize: 100 } as any).firstPage(),
  ]);
  const next: AccountSnapshot = { ...snapshot, updatedAt: Date.now() };
  if (bal.status === "fulfilled") next.cash = Number(bal.value.balance) / 1e6;
  else log.warn(`saldo: ${String(bal.reason)}`);
  if (pf.status === "fulfilled") next.portfolio = num(pf.value.value);
  if (posPage.status === "fulfilled") {
    next.positions = posPage.value.items
      // Esconde apostas perdidas já resolvidas (valor zero, nada a resgatar).
      .filter((p) => num(p.currentSize) > 0.0001 && !(p.redeemable && num(p.currentValue) <= 0))
      .map((p) => ({
        assetId: String(p.assetId),
        conditionId: String(p.conditionId),
        title: p.title ?? "",
        outcome: p.outcome ?? "",
        size: num(p.currentSize),
        avgPrice: num(p.avgPrice),
        cost: num(p.totalCostUsdc),
        currentPrice: num(p.currentPrice),
        value: num(p.currentValue),
        pnl: num(p.totalPnl),
        redeemable: p.redeemable,
        eventSlug: p.eventSlug,
        lastAt: p.lastEventAt ? Number(p.lastEventAt) : undefined,
      }))
      .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  } else log.warn(`posições: ${String(posPage.reason)}`);
  snapshot = next;
  for (const l of listeners) l(snapshot);
}

/** Coalesce: várias chamadas seguidas resultam em no máximo 2 refreshes. */
export function refreshAccount(): Promise<void> {
  if (inflight) {
    pendingAgain = true;
    return inflight;
  }
  inflight = doRefresh()
    .catch((e) => log.warn(`conta: ${String(e)}`))
    .finally(() => {
      inflight = null;
      if (pendingAgain) {
        pendingAgain = false;
        refreshAccount();
      }
    });
  return inflight;
}

export const getAccount = () => snapshot;
export function onAccountChanged(fn: (s: AccountSnapshot) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function startAccountLoop(intervalMs = 10_000) {
  refreshAccount();
  setInterval(refreshAccount, intervalMs);
}
