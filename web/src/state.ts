// Estado da interface: mesa (painéis abertos), preferências e notificações.
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";

const LS = "predict-desk:v1";
type Persisted = {
  desk: { eventId: string; marketId: string }[];
  presets: number[];
  stake: number; // legado; o stake agora é por mesa (panelStake)
  panelStake: Record<string, number>; // stake (USD) de cada mesa, por eventId
  slippageTicks: number;
  orderType: "FAK" | "FOK";
  panelMode: Record<string, "market" | "limit">; // por partida (eventId)
  menuOpen: boolean;
  sports: Record<string, boolean>; // legado (não usado): Dota 2 sempre visível
  includeCs2: boolean; // CS2 é opcional e começa desligado
  confirmBigOrders: number;
};
const defaults: Persisted = {
  desk: [],
  presets: [5, 10, 20, 30, 100],
  stake: 10,
  panelStake: {},
  slippageTicks: 3,
  orderType: "FAK",
  panelMode: {},
  menuOpen: false,
  sports: {},
  includeCs2: false,
  confirmBigOrders: 200,
};
let saved: Partial<Persisted> = {};
try {
  saved = JSON.parse(localStorage.getItem(LS) ?? "{}");
} catch {}

// Presets fixos da mesa (não herdam valores antigos salvos no navegador).
// Stake por mesa vale só durante a sessão: ao abrir a mesa, todas começam em DEFAULT_STAKE ($10).
export const [prefs, setPrefs] = createStore<Persisted>({ ...defaults, ...saved, presets: defaults.presets, orderType: "FAK", panelStake: {} });

// ---------- esportes ----------
// Dota 2 é o padrão e sempre aparece; CS2 só com "Incluir CS2" ligado (pref nova, então
// preferências antigas salvas em `sports` não religam o CS2).
export const sportVisible = (sport: string) => (sport === "cs2" || sport === "csgo" ? prefs.includeCs2 === true : true);
export function setIncludeCs2(on: boolean) {
  setPrefs("includeCs2", on);
  persist();
}

// ---------- stake por mesa ----------
export const DEFAULT_STAKE = 10;
export const stakeOf = (eventId: string) => prefs.panelStake[eventId] ?? DEFAULT_STAKE;
export function setStake(eventId: string, v: number) {
  setPrefs("panelStake", eventId, Number.isFinite(v) && v > 0 ? v : DEFAULT_STAKE);
  persist();
}
/** Mesa sob o mouse (atalhos 1–4 mudam o stake só dela). */
export const [hoverPanel, setHoverPanel] = createSignal<string | null>(null);

let saveTimer: number | undefined;
export function persist() {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => localStorage.setItem(LS, JSON.stringify(prefs)), 200);
}

export const MAX_PANELS = 4;
export function openPanel(eventId: string, marketId: string) {
  const i = prefs.desk.findIndex((d) => d.eventId === eventId);
  if (i >= 0) {
    setPrefs("desk", i, { eventId, marketId });
  } else {
    const next = [{ eventId, marketId }, ...prefs.desk].slice(0, MAX_PANELS);
    setPrefs("desk", next);
  }
  persist();
}
/** Move a mesa `fromId` para a posição da mesa `toId` (drag-and-drop). */
export function movePanel(fromId: string, toId: string) {
  if (fromId === toId) return;
  const list = [...prefs.desk];
  const from = list.findIndex((d) => d.eventId === fromId);
  const to = list.findIndex((d) => d.eventId === toId);
  if (from < 0 || to < 0) return;
  const [item] = list.splice(from, 1);
  list.splice(to, 0, item);
  setPrefs("desk", list);
  persist();
}
export function closePanel(eventId: string) {
  setPrefs("desk", (d) => d.filter((x) => x.eventId !== eventId));
  persist();
}

// ---------- toasts ----------
export type ToastAction = { label: string; run: () => void; primary?: boolean };
export type Toast = { id: number; kind: "ok" | "err" | "info"; title: string; body?: string; actions?: ToastAction[]; sticky?: boolean };
const [toasts, setToasts] = createSignal<Toast[]>([]);
export { toasts };
let tid = 1;
// Avisos que exigem atenção (ordem falhou/travada) nunca são empurrados para fora pelos novos.
const keep = (l: Toast[]) => {
  const sticky = l.filter((t) => t.sticky);
  const rest = l.filter((t) => !t.sticky).slice(0, Math.max(3, 6 - sticky.length));
  return l.filter((t) => sticky.includes(t) || rest.includes(t));
};
export const dismissToast = (id: number) => setToasts((l) => l.filter((x) => x.id !== id));
export function toast(kind: Toast["kind"], title: string, body?: string, ttl = 5000) {
  const t = { id: tid++, kind, title, body };
  setToasts((l) => keep([t, ...l]));
  setTimeout(() => dismissToast(t.id), ttl);
}

/**
 * Aviso que muda de conteúdo enquanto a ordem anda (enviando → executada → na rede). Some `ttl` ms após `done`;
 * `done(0)` deixa fixo até o usuário fechar (usado quando a ordem falhou ou travou).
 */
export function liveToast(kind: Toast["kind"], title: string, body?: string) {
  const id = tid++;
  let timer: number | undefined;
  let sticky = false;
  setToasts((l) => keep([{ id, kind, title, body }, ...l]));
  const update = (k: Toast["kind"], t: string, b?: string, actions?: ToastAction[]) =>
    setToasts((l) => {
      const n: Toast = { id, kind: k, title: t, body: b, actions, sticky };
      return l.some((x) => x.id === id) ? l.map((x) => (x.id === id ? n : x)) : keep([n, ...l]);
    });
  const done = (ttl = 5000) => {
    clearTimeout(timer);
    sticky = ttl <= 0;
    setToasts((l) => l.map((x) => (x.id === id ? { ...x, sticky } : x)));
    if (!sticky) timer = window.setTimeout(() => dismissToast(id), ttl);
  };
  done(120_000); // segurança: um aviso "em andamento" nunca fica para sempre
  return { update, done, close: () => (clearTimeout(timer), dismissToast(id)) };
}

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
