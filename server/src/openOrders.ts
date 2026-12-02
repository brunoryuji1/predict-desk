// Ordens limitadas abertas (no book) e cancelamento.
// A lista fica em memória e é atualizada a cada evento do canal "user", após cada ordem/cancelamento e a cada 15 s.
import { DeskError, describeError, getSecure, withTimings } from "./poly";
import { log } from "./log";

export type DeskOpenOrder = {
  id: string;
  assetId: string;
  conditionId: string;
  side: string;
  price: number;
  size: number; // shares originais
  matched: number; // shares já executadas
  remaining: number; // shares ainda no book
  createdAt: string;
};

let orders: DeskOpenOrder[] = [];
let lastHash = "";
const listeners = new Set<(o: DeskOpenOrder[]) => void>();
let inflight: Promise<void> | null = null;
let pendingAgain = false;

async function doRefresh() {
  const c = getSecure();
  const next: DeskOpenOrder[] = [];
  for await (const page of c.listOpenOrders()) {
    for (const o of page.items) {
      const size = Number(o.originalSize);
      const matched = Number(o.sizeMatched);
      next.push({
        id: String(o.id),
        assetId: String(o.assetId),
        conditionId: String(o.conditionId),
        side: String(o.side).toUpperCase(),
        price: Number(o.price),
        size,
        matched,
        remaining: Math.max(0, size - matched),
        createdAt: String(o.createdAt),
      });
    }
  }
  orders = next;
  const hash = JSON.stringify(next);
  if (hash !== lastHash) {
    lastHash = hash;
    for (const l of listeners) l(orders);
  }
}

/** Coalesce: chamadas seguidas viram no máximo 2 consultas. */
export function refreshOpenOrders(): Promise<void> {
  if (inflight) {
    pendingAgain = true;
    return inflight;
  }
  inflight = doRefresh()
    .catch((e) => log.warn(`ordens abertas: ${describeError(e)}`))
    .finally(() => {
      inflight = null;
      if (pendingAgain) {
        pendingAgain = false;
        refreshOpenOrders();
      }
    });
  return inflight;
}

export const getOpenOrders = () => orders;
export function onOpenOrdersChanged(fn: (o: DeskOpenOrder[]) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function startOpenOrdersLoop(intervalMs = 15_000) {
  refreshOpenOrders();
  setInterval(refreshOpenOrders, intervalMs);
}

/** Cancela uma ordem (orderId) ou todas as ordens abertas de um asset (assetId). */
export async function cancel(req: { orderId?: string; assetId?: string }) {
  const c = getSecure();
  const t0 = performance.now();
  let ids: string[];
  if (req.orderId) ids = [req.orderId];
  else if (req.assetId) ids = orders.filter((o) => o.assetId === req.assetId).map((o) => o.id);
  else throw new DeskError("BAD_REQUEST", "orderId ou assetId obrigatório");
  if (!ids.length) return { canceled: [], notCanceled: {}, ms: 0 };
  const { result } = await withTimings(() => (ids.length === 1 ? c.cancelOrder({ orderId: ids[0] }) : c.cancelOrders({ orderIds: ids })));
  const ms = +(performance.now() - t0).toFixed(1);
  log.info(`CANCELADAS ${ids.length} ordem(ns) em ${ms}ms`);
  refreshOpenOrders();
  return { ...(result as object), ms };
}
