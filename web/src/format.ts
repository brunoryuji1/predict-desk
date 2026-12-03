const usd = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const int = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat("pt-BR", { notation: "compact", maximumFractionDigits: 1 });

export const fUsd = (v: number) => usd.format(v);
export const fInt = (v: number) => int.format(v);
export const fCompact = (v: number) => compact.format(v);
// Horários sempre no fuso de Lisboa (Europe/Lisbon: o Intl ajusta verão/inverno automaticamente).
export const TZ = "Europe/Lisbon";
const lisDateTime = new Intl.DateTimeFormat("pt-PT", { timeZone: TZ, day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const lisTime = new Intl.DateTimeFormat("pt-PT", { timeZone: TZ, hour: "2-digit", minute: "2-digit", second: "2-digit" });
const lisDay = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" });
const toDate = (v: string | number | Date) => (v instanceof Date ? v : new Date(typeof v === "number" && v < 1e12 ? v * 1000 : v));
/** "03/12, 15:00" em Lisboa. Aceita ISO, epoch ms ou epoch s. */
export const fLisbon = (v: string | number | Date | null | undefined) => (v == null || v === "" ? "—" : lisDateTime.format(toDate(v)));
/** "15:00:12" em Lisboa. */
export const fLisbonTime = (v: string | number | Date | null | undefined) => (v == null || v === "" ? "—" : lisTime.format(toDate(v)));
/** Mesmo dia civil em Lisboa? */
export const sameLisbonDay = (a: Date, b: Date) => lisDay.format(a) === lisDay.format(b);
const k1 = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, useGrouping: false });
/** Compacto curto para colunas estreitas (padrão da Polymarket): 950 · 81K · 1.4K · 5.2M · 1.1B. */
export function fK(v: number) {
  const a = Math.abs(v);
  // Arredonda antes de escolher a unidade: 999.960 vira 1M, não "1000K".
  // Com 3 dígitos inteiros, sem decimal (170K, não 170.1K): cabe na coluna estreita.
  const unit = (x: number, u: string) => `${Math.abs(x) >= 99.95 ? Math.round(x) : k1.format(x)}${u}`;
  if (a >= 999.95e6) return unit(v / 1e9, "B");
  if (a >= 999_500) return unit(v / 1e6, "M");
  if (a >= 999.5) return unit(v / 1e3, "K");
  return int.format(v);
}
export const fOdd = (p: number | null | undefined) => (p && p > 0 ? usd.format(1 / p) : "—");
export const fCents = (p: number) => `${(p * 100).toFixed(p * 100 < 10 ? 2 : 1).replace(".", ",")}¢`;
export const fSigned = (v: number) => `${v >= 0 ? "+" : "−"}$${usd.format(Math.abs(v))}`;
/** Início da partida em Lisboa: "hoje 15:00" · "amanhã 09:30" · "05/12 21:00" (dia civil de Lisboa, verão/inverno automático). */
export function fStart(iso: string | null | undefined, now: Date = new Date()) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hm = lisHM.format(d);
  if (sameLisbonDay(d, now)) return `hoje ${hm}`;
  // +36h a partir do meio-dia evita erros de 23/25h nos dias de troca de horário.
  if (sameLisbonDay(d, new Date(lisNoon(now) + 86_400_000))) return `amanhã ${hm}`;
  if (sameLisbonDay(d, new Date(lisNoon(now) - 86_400_000))) return `ontem ${hm}`;
  return `${lisDM.format(d)} ${hm}`;
}
const lisHM = new Intl.DateTimeFormat("pt-PT", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const lisDM = new Intl.DateTimeFormat("pt-PT", { timeZone: TZ, day: "2-digit", month: "2-digit" });
/** Epoch (ms) aproximado do meio-dia do dia civil de Lisboa que contém `d` (offset Lisboa ∈ {0, +1h}). */
function lisNoon(d: Date) {
  const [y, m, day] = lisDay.format(d).split("-").map(Number);
  return Date.UTC(y, m - 1, day, 12);
}
export function boLabel(title: string) {
  const m = /\(BO(\d)\)/i.exec(title);
  return m ? `BO${m[1]}` : "";
}
export const SPORT_LABEL: Record<string, string> = { dota2: "Dota 2", cs2: "CS2", csgo: "CS2", lol: "LoL", valorant: "Valorant" };
export const sportLabel = (s: string) => SPORT_LABEL[s] ?? s.toUpperCase();
