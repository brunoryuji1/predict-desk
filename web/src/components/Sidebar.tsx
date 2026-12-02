import { createMemo, createSignal, For, Show } from "solid-js";
import { events, type DeskEvent } from "../api";
import { MAX_PANELS, openPanel, persist, prefs, setPrefs } from "../state";
import { boLabel, fStart, sportLabel } from "../format";

function defaultMarket(e: DeskEvent) {
  return e.markets.find((m) => m.type === "moneyline") ?? e.markets[0];
}

export function Sidebar() {
  const [league, setLeague] = createSignal<string>("");
  const [q, setQ] = createSignal("");

  const sports = createMemo(() => [...new Set(events.map((e) => e.sport))]);
  const enabled = (s: string) => prefs.sports[s] !== false;

  const filtered = createMemo(() => {
    const term = q().trim().toLowerCase();
    return events.filter(
      (e) =>
        enabled(e.sport) &&
        (!league() || e.league === league()) &&
        (!term || e.title.toLowerCase().includes(term)),
    );
  });
  const leagues = createMemo(() => {
    const m = new Map<string, number>();
    for (const e of events) if (enabled(e.sport)) m.set(e.league || "Outros", (m.get(e.league || "Outros") ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  });
  const onDesk = (id: string) => prefs.desk.some((d) => d.eventId === id);

  return (
    <aside class="sidebar">
      <div class="sports">
        <For each={sports()}>
          {(s) => (
            <label class="chk">
              <input
                type="checkbox"
                checked={enabled(s)}
                onChange={(x) => {
                  setPrefs("sports", s, x.currentTarget.checked);
                  persist();
                }}
              />
              {sportLabel(s)}
            </label>
          )}
        </For>
      </div>
      <input class="search" placeholder="Buscar time…" value={q()} onInput={(e) => setQ(e.currentTarget.value)} />
      <div class="leagues">
        <button classList={{ active: !league() }} onClick={() => setLeague("")}>
          Todos <span>{events.filter((e) => enabled(e.sport)).length}</span>
        </button>
        <For each={leagues()}>
          {([l, n]) => (
            <button classList={{ active: league() === l }} onClick={() => setLeague(l)}>
              <span class="ellipsis">{l}</span> <span>{n}</span>
            </button>
          )}
        </For>
      </div>
      <div class="section-title">
        Partidas <span class="muted">{filtered().length} · {prefs.desk.length}/{MAX_PANELS} na mesa</span>
      </div>
      <div class="matches">
        <For each={filtered()} fallback={<div class="muted small pad">Nenhuma partida aberta.</div>}>
          {(e) => {
            const teams = () => (e.teams.length >= 2 ? e.teams : defaultMarket(e)?.outcomes.map((n) => ({ name: n, logo: undefined })) ?? []);
            return (
              <button
                class="match"
                classList={{ selected: onDesk(e.id), live: e.live }}
                onClick={() => openPanel(e.id, defaultMarket(e)!.id)}
              >
                <For each={teams().slice(0, 2)}>
                  {(t) => (
                    <div class="team">
                      <Show when={t.logo} fallback={<span class="logo ph" />}>
                        <img class="logo" src={t.logo} alt="" loading="lazy" decoding="async" />
                      </Show>
                      <span class="ellipsis">{t.name}</span>
                    </div>
                  )}
                </For>
                <div class="meta">
                  {sportLabel(e.sport)} · {boLabel(e.title)} ·{" "}
                  {e.live ? <span class="live">ao vivo {e.score?.split("|")[1] ?? ""}</span> : fStart(e.startTime)}
                  <span class="grow" />
                  {onDesk(e.id) ? "✓" : "+"}
                </div>
              </button>
            );
          }}
        </For>
      </div>
    </aside>
  );
}
