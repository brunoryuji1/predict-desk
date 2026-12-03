import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { events, type DeskEvent } from "../api";
import { closePanel, MAX_PANELS, openPanel, prefs, setIncludeCs2, sportVisible } from "../state";
import { boLabel, fStart, sportLabel } from "../format";

function defaultMarket(e: DeskEvent) {
  return e.markets.find((m) => m.type === "moneyline") ?? e.markets[0];
}

/** Placar da série ("000-000|1-1|Bo3" → "1-1") e mapa atual ("3/3" → "M3"). */
function liveLabel(e: DeskEvent) {
  const series = e.score?.split("|")[1] ?? "";
  const map = /^(\d+)\/\d+$/.exec(e.period ?? "")?.[1];
  return ["ao vivo", series, map && map !== "0" ? `· M${map}` : ""].filter(Boolean).join(" ");
}

const startMs = (e: DeskEvent) => {
  const t = e.startTime ? Date.parse(e.startTime) : NaN;
  return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
};

export function Sidebar() {
  const [league, setLeague] = createSignal<string>("");
  const [q, setQ] = createSignal("");

  const leagueOf = (e: DeskEvent) => e.league || "Outros";
  const leagueKey = (e: DeskEvent) => `${e.sport}|${leagueOf(e)}`;

  // Partidas visíveis (Dota 2 sempre; CS2 só se incluído), ao vivo primeiro e depois por horário.
  const visible = createMemo(() =>
    events
      .filter((e) => !e.ended && sportVisible(e.sport) && e.markets.length)
      .sort((a, b) => (a.live !== b.live ? (a.live ? -1 : 1) : startMs(a) - startMs(b))),
  );
  const hasCs2 = createMemo(() => events.some((e) => e.sport === "cs2" || e.sport === "csgo"));

  const filtered = createMemo(() => {
    const term = q().trim().toLowerCase();
    return visible().filter(
      (e) =>
        (!league() || leagueKey(e) === league()) &&
        (!term || e.title.toLowerCase().includes(term) || e.teams.some((t) => t.name.toLowerCase().includes(term))),
    );
  });
  // Ligas agrupadas por esporte (Dota 2 primeiro), mais partidas no topo.
  const leagues = createMemo(() => {
    const m = new Map<string, { sport: string; name: string; n: number; live: number }>();
    for (const e of visible()) {
      const k = leagueKey(e);
      const cur = m.get(k) ?? { sport: e.sport, name: leagueOf(e), n: 0, live: 0 };
      cur.n++;
      if (e.live) cur.live++;
      m.set(k, cur);
    }
    const order = (s: string) => (s === "dota2" ? 0 : 1);
    return [...m.entries()].sort(
      (a, b) => order(a[1].sport) - order(b[1].sport) || b[1].live - a[1].live || b[1].n - a[1].n,
    );
  });
  // Liga escolhida some (ex.: desligou CS2) → volta para "Todas".
  createEffect(() => {
    if (league() && !leagues().some(([k]) => k === league())) setLeague("");
  });
  const onDesk = (id: string) => prefs.desk.some((d) => d.eventId === id);
  const liveCount = () => visible().filter((e) => e.live).length;

  return (
    <aside class="sidebar">
      <div class="sports">
        <span class="chk" title="Dota 2 é o padrão e aparece sempre">
          <b>Dota 2</b>
        </span>
        <label class="chk" title={hasCs2() ? "" : "Sem partidas de CS2 abertas agora"}>
          <input type="checkbox" checked={prefs.includeCs2} onChange={(x) => setIncludeCs2(x.currentTarget.checked)} />
          Incluir CS2
        </label>
      </div>
      <input class="search" placeholder="Buscar time…" value={q()} onInput={(e) => setQ(e.currentTarget.value)} />
      <div class="leagues">
        <button classList={{ active: !league() }} onClick={() => setLeague("")}>
          <span>
            Todas <Show when={liveCount()}>{(n) => <span class="live">· {n()} ao vivo</span>}</Show>
          </span>
          <span>{visible().length}</span>
        </button>
        <For each={leagues()}>
          {([k, l]) => (
            <button classList={{ active: league() === k }} onClick={() => setLeague(k)} title={`${sportLabel(l.sport)} · ${l.name}`}>
              <span class="ellipsis">
                <Show when={prefs.includeCs2}>
                  <span class="muted">{sportLabel(l.sport)} · </span>
                </Show>
                {l.name}
              </span>
              <span>
                <Show when={l.live}>
                  <span class="live">● </span>
                </Show>
                {l.n}
              </span>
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
            const teams = () =>
              e.teams.length >= 2
                ? e.teams
                : (defaultMarket(e)?.outcomes.map((n) => ({ name: n, logo: undefined as string | undefined })) ?? []);
            return (
              <button
                class="match"
                classList={{ selected: onDesk(e.id), live: e.live }}
                title={onDesk(e.id) ? "Clique para tirar da mesa" : "Clique para colocar na mesa"}
                onClick={() => {
                  // Clique coloca; clicar de novo na mesma partida tira da mesa (ordens abertas não são canceladas).
                  if (onDesk(e.id)) return closePanel(e.id);
                  const m = defaultMarket(e);
                  if (m) openPanel(e.id, m.id);
                }}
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
                  <Show when={prefs.includeCs2}>{sportLabel(e.sport)} · </Show>
                  <Show when={boLabel(e.title)}>{(bo) => <>{bo()} · </>}</Show>
                  {e.live ? <span class="live">{liveLabel(e)}</span> : fStart(e.startTime)}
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
