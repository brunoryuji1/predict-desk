/**
 * Partida fora do catálogo (mapa já fechado, série encerrada): rótulo e times tirados do título da Polymarket,
 * ex.: "Dota 2: Natus Vincere vs Xtreme Gaming - Game 2 Winner" → "Mapa 2", [Natus Vincere, Xtreme Gaming].
 */
export function parseTitle(title: string): { label: string; teams: string[] } {
  const body = title.replace(/^[^:]{1,30}:\s*/, ""); // "Dota 2: "
  const dash = body.indexOf(" - ");
  const match = (dash >= 0 ? body.slice(0, dash) : body).replace(/\s*\((?:BO|Bo|bo)\d+\)\s*/g, " ").trim();
  const suffix = dash >= 0 ? body.slice(dash + 3).trim() : "";
  const teams = match.split(/\s+vs\.?\s+/i).map((t) => t.trim()).filter(Boolean);
  const n = /\b(?:game|map|mapa|jogo)\s*(\d+)/i.exec(suffix)?.[1];
  let label: string;
  if (n) label = `Mapa ${n}`;
  else if (/handicap|spread|o\/u|over|under|total/i.test(suffix)) label = suffix;
  else label = "Vencedor da série";
  return { label, teams: teams.length === 2 ? teams : [] };
}
