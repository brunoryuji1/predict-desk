// Top holders por outcome, com cache curto para não martelar a Data API.
import { publicClient } from "./poly";

export type DeskHolder = {
  wallet: string;
  name: string;
  amount: number;
  avgPrice: number | null;
  value: number | null;
  pnl: number | null;
};

const cache = new Map<string, { at: number; data: Record<string, DeskHolder[]>; p?: Promise<Record<string, DeskHolder[]>> }>();
const TTL = 5_000;

async function load(conditionId: string, limit: number): Promise<Record<string, DeskHolder[]>> {
  const page = await publicClient
    .listMarketHolders({ conditionIds: [conditionId], pageSize: Math.min(limit, 100), includePnl: true })
    .firstPage();
  const out: Record<string, DeskHolder[]> = {};
  for (const group of page.items) {
    out[String(group.assetId)] = group.holders.slice(0, limit).map((h) => ({
      wallet: String(h.wallet),
      name: h.name || h.pseudonym || `${String(h.wallet).slice(0, 8)}…`,
      amount: Number(h.amount),
      avgPrice: h.avgPrice != null ? Number(h.avgPrice) : null,
      value: h.currentValue != null ? Number(h.currentValue) : null,
      pnl: h.totalPnl != null ? Number(h.totalPnl) : null,
    }));
  }
  return out;
}

export async function getHolders(conditionId: string, limit = 6) {
  const hit = cache.get(conditionId);
  if (hit && Date.now() - hit.at < TTL) return hit.data;
  if (hit?.p) return hit.p;
  const p = load(conditionId, limit);
  cache.set(conditionId, { at: hit?.at ?? 0, data: hit?.data ?? {}, p });
  try {
    const data = await p;
    cache.set(conditionId, { at: Date.now(), data });
    return data;
  } catch (e) {
    cache.delete(conditionId);
    if (hit) return hit.data;
    throw e;
  }
}
