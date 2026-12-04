// Acompanhamento ao vivo de ordens enviadas pela mesa (cashout e compra).
// - Status na rede de cada ordem, pelo canal "user" da Polymarket que o servidor repassa:
//   MATCHED (casada) → MINED (minerada) → CONFIRMED (confirmada), ou RETRYING / FAILED.
//   O evento pode chegar antes da resposta HTTP da ordem: guardamos tudo por orderId.
// - Saldo real do token na CLOB, consultado a cada 500 ms (uma consulta por vez) só enquanto alguém acompanha.
import { api, onUserEvent } from "./api";

const statusBy = new Map<string, { st: string; at: number }>();
const listeners = new Set<(orderId: string, status: string) => void>();

function record(id: string, st: string) {
  if (!id || !st || statusBy.get(id)?.st === st) return;
  statusBy.set(id, { st, at: Date.now() });
  if (statusBy.size > 500) {
    const cut = Date.now() - 10 * 60_000;
    for (const [k, v] of statusBy) if (v.at < cut) statusBy.delete(k);
  }
  for (const l of listeners) l(id, st);
}

onUserEvent((e: any) => {
  if ((e?.type ?? e?.event_type) !== "trade") return;
  const p = e.payload ?? e;
  const st = String(p.status ?? "").toUpperCase();
  record(String(p.takerOrderId ?? p.taker_order_id ?? ""), st);
  for (const m of p.makerOrders ?? p.maker_orders ?? []) record(String(m.orderId ?? m.order_id ?? ""), st);
});

export const chainStatus = (orderId: string) => statusBy.get(orderId)?.st;
export function onChainStatus(fn: (orderId: string, status: string) => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const PT: Record<string, string> = { MATCHED: "casada", MINED: "minerada", CONFIRMED: "confirmada", RETRYING: "reenviando", FAILED: "falhou" };
/** Resumo para a tela: "rede: confirmada", "rede: minerada", "rede: casada, aguardando…", "rede: 1 falhou". */
export function chainSummary(ids: string[]): string | undefined {
  if (!ids.length) return undefined;
  const st = ids.map((id) => chainStatus(id) ?? "MATCHED");
  const n = (k: string) => st.filter((x) => x === k).length;
  if (n("FAILED")) return `rede: ${n("FAILED")} falhou`;
  if (n("CONFIRMED") === st.length) return `rede: ${PT.CONFIRMED}`;
  if (n("RETRYING")) return `rede: ${PT.RETRYING}…`;
  if (n("MINED") + n("CONFIRMED") === st.length) return `rede: ${PT.MINED}`;
  return `rede: ${PT.MATCHED}…`;
}

/** Consulta o saldo do token a cada `everyMs` (nunca duas ao mesmo tempo) até chamar a função devolvida. */
export function pollBalance(assetId: string, onValue: (shares: number) => void, everyMs = 500) {
  let on = true, busy = false;
  const tick = async () => {
    if (!on || busy) return;
    busy = true;
    try {
      const w = await Promise.race([api.tokenBalance(assetId), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2_000))]);
      if (on) onValue(w);
    } catch {
    } finally {
      busy = false;
    }
  };
  const t = window.setInterval(tick, everyMs);
  tick();
  return () => {
    on = false;
    clearInterval(t);
  };
}
