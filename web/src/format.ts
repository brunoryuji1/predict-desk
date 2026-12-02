const usd = new Intl.NumberFormat("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const int = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat("pt-BR", { notation: "compact", maximumFractionDigits: 1 });
const timeFmt = new Intl.DateTimeFormat("pt-BR", { hour: "2-digit", minute: "2-digit" });
const dayFmt = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit" });

export const fUsd = (v: number) => usd.format(v);
export const fInt = (v: number) => int.format(v);
export const fCompact = (v: number) => compact.format(v);
const k1 = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 1 });
/** Compacto curto para colunas estreitas: 950 · 1,4k · 2,3M. */
export function fK(v: number) {
  const a = Math.abs(v);
  if (a >= 1e6) return `${k1.format(v / 1e6)}M`;
  if (a >= 1e3) return `${k1.format(v / 1e3)}k`;
  return int.format(v);
}
export const fOdd = (p: number | null | undefined) => (p && p > 0 ? usd.format(1 / p) : "—");
export const fCents = (p: number) => `${(p * 100).toFixed(p * 100 < 10 ? 2 : 1).replace(".", ",")}¢`;
export const fSigned = (v: number) => `${v >= 0 ? "+" : "−"}$${usd.format(Math.abs(v))}`;
export function fStart(iso: string | null) {
  if (!iso) return "";
  const d = new Date(iso);
  const today = new Date();
  return d.toDateString() === today.toDateString() ? `hoje ${timeFmt.format(d)}` : `${dayFmt.format(d)} ${timeFmt.format(d)}`;
}
export function boLabel(title: string) {
  const m = /\(BO(\d)\)/i.exec(title);
  return m ? `BO${m[1]}` : "";
}
export const SPORT_LABEL: Record<string, string> = { dota2: "Dota 2", cs2: "CS2", csgo: "CS2", lol: "LoL", valorant: "Valorant" };
export const sportLabel = (s: string) => SPORT_LABEL[s] ?? s.toUpperCase();
