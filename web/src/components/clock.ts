import { createSignal } from "solid-js";

// Relógio compartilhado (1 Hz) para "há Xs" sem timers por componente.
const [now, setNow] = createSignal(performance.now());
setInterval(() => setNow(performance.now()), 1000);
export { now };
