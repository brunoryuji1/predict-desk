// Canal privado "user": ordens e fills em tempo real.
// Reconecta com backoff e, a cada reconexão, ressincroniza a conta via REST
// (o stream não reenvia o que se perdeu durante a queda).
import { getSecure } from "./poly";
import { refreshAccount } from "./account";
import { refreshOpenOrders } from "./openOrders";
import { log } from "./log";

type Listener = (evt: unknown) => void;
const listeners = new Set<Listener>();
export const onUserEvent = (fn: Listener) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};
export let userStreamUp = false;

export async function startUserStream() {
  let backoff = 500;
  for (;;) {
    try {
      const client = getSecure();
      const stream = await client.subscribe([{ topic: "user" }]);
      userStreamUp = true;
      backoff = 500;
      log.info("Canal user conectado");
      refreshAccount();
      refreshOpenOrders();
      for await (const evt of stream as AsyncIterable<any>) {
        for (const l of listeners) l(evt);
        const kind = evt?.type ?? evt?.event_type;
        if (kind === "trade" || kind === "order") {
          refreshAccount();
          refreshOpenOrders();
        }
      }
      log.warn("Canal user encerrado, reconectando…");
    } catch (e) {
      log.warn(`Canal user caiu: ${String((e as any)?.message ?? e)}`);
    }
    userStreamUp = false;
    await Bun.sleep(backoff);
    backoff = Math.min(backoff * 2, 10_000);
  }
}
