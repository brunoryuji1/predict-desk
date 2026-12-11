import { expect, test } from "bun:test";
import { parseTitle } from "./titles";

test("mapa", () => {
  expect(parseTitle("Dota 2: Natus Vincere vs Xtreme Gaming - Game 2 Winner")).toEqual({ label: "Mapa 2", teams: ["Natus Vincere", "Xtreme Gaming"] });
});
test("série com (BO3)", () => {
  expect(parseTitle("Dota 2: Team Synapse vs V (BO3) - Esports Pro Circuit")).toEqual({ label: "Vencedor da série", teams: ["Team Synapse", "V"] });
});
test("sem sufixo", () => {
  expect(parseTitle("Aurora vs PlayTime")).toEqual({ label: "Vencedor da série", teams: ["Aurora", "PlayTime"] });
});
test("handicap mantém o sufixo", () => {
  expect(parseTitle("CS2: FaZe vs NAVI - Map Handicap (-1.5)").label).toBe("Map Handicap (-1.5)");
});
