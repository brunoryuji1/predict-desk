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

// Mudanças feitas por nós (ordem colocada / cancelada) entram na lista na hora, sem esperar outra ida ao CLOB.
// Uma consulta que começou ANTES da mudança não a conhece: ela é reaplicada por cima dessa consulta.
// Consultas que começaram depois valem como estão (a ordem pode ter sido executada ou cancelada em outro lugar).
const localAdds = new Map<string, { o: DeskOpenOrder; at: number }>();
const localCancels = new Map<string, number>();
let clock = 0; // contador monotônico (Date.now() pode repetir no mesmo ms)

function publish(next: DeskOpenOrder[]) {
  orders = next;
  const hash = JSON.stringify(next);
  if (hash !== lastHash) {
    lastHash = hash;
    for (const l of listeners) l(orders);
  }
}

function overlay(list: DeskOpenOrder[], startedAt: number): DeskOpenOrder[] {
  for (const [id, at] of localCancels) if (at < startedAt) localCancels.delete(id);
  for (const [id, a] of localAdds) if (a.at < startedAt) localAdds.delete(id);
  const out = list.filter((o) => !localCancels.has(o.id));
  for (const [id, a] of localAdds) if (!localCancels.has(id) && !out.some((o) => o.id === id)) out.push(a.o);
  return out;
}

async function doRefresh() {
  const c = getSecure();
  const startedAt = ++clock;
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
  publish(overlay(next, startedAt));
}

/** Ordem limite acabou de ser aceita no book: aparece na mesa na hora (a consulta seguinte confirma). */
export function addLocalOrder(o: DeskOpenOrder) {
  localAdds.set(o.id, { o, at: ++clock });
  if (!orders.some((x) => x.id === o.id)) publish([...orders, o]);
}

/** Ordens canceladas por nós: saem da mesa na hora. */
export function removeLocalOrders(ids: string[]) {
  if (!ids.length) return;
  const at = ++clock;
  for (const id of ids) {
    localCancels.set(id, at);
    localAdds.delete(id);
  }
  const gone = new Set(ids);
  publish(orders.filter((o) => !gone.has(o.id)));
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
  if (!ids.length) return { canceled: [] as string[], notCanceled: {}, ms: 0 };
  const { result } = await withTimings(() => (ids.length === 1 ? c.cancelOrder({ orderId: ids[0] }) : c.cancelOrders({ orderIds: ids })));
  const ms = +(performance.now() - t0).toFixed(1);
  log.info(`CANCELADAS ${ids.length} ordem(ns) em ${ms}ms`);
  const canceled = (result as { canceled?: unknown })?.canceled;
  if (Array.isArray(canceled)) removeLocalOrders(canceled.map(String));
  refreshOpenOrders();
  return { ...(result as object), ms };
}
