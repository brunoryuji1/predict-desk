import { createEffect, createMemo, For, on, onCleanup, Show } from "solid-js";
import { api, events, status } from "../api";
import { subscribe } from "../marketWs";
import { closePanel, openPanel, persist, prefs, setPrefs } from "../state";
import { boLabel, sportLabel } from "../format";
import { Ladder } from "./Ladder";
import { Holders } from "./Holders";
import { Positions } from "./Positions";

export function Panel(props: { eventId: string; marketId: string }) {
  const ev = createMemo(() => events.find((e) => e.id === props.eventId));
  const market = createMemo(() => {
    const e = ev();
    return e?.markets.find((m) => m.id === props.marketId) ?? e?.markets[0];
  });

  // Assina os books deste mercado (e pré-aquece metadados no servidor).
  createEffect(
    on(
      () => market()?.assetIds.join(","),
      (key) => {
        const m = market();
        if (!key || !m) return;
        const off = subscribe(m.assetIds);
        api.warm(m.assetIds);
        onCleanup(off);
      },
    ),
  );

  const tradable = () => !!status()?.tradingEnabled && !!market()?.acceptingOrders;

  return (
    <Show
      when={ev()}
      fallback={
        <article class="panel">
          <div class="panel-top">
            <span class="muted">Partida encerrada ou indisponível</span>
            <button class="icon" onClick={() => closePanel(props.eventId)}>✕</button>
          </div>
        </article>
      }
    >
      {(e) => (
        <article class="panel">
          <div class="panel-top">
            <select
              class="market-select"
              value={market()?.id}
              onChange={(x) => openPanel(e().id, x.currentTarget.value)}
            >
              <For each={e().markets}>{(m) => <option value={m.id}>{m.group}</option>}</For>
            </select>
            <Show when={e().live}>
              <span class="live-pill">● ao vivo</span>
            </Show>
            <Show when={e().score}>
              <span class="score">{e().score!.split("|").slice(1, 2).join("") || e().score}</span>
            </Show>
            <span class="grow" />
            <a class="icon" href={`https://polymarket.com/event/${e().slug}`} target="_blank" rel="noreferrer" title="Abrir na Polymarket">↗</a>
            <button class="icon" onClick={() => closePanel(e().id)} title="Fechar">✕</button>
          </div>
          <div class="panel-title">
            <span class="muted">{sportLabel(e().sport)} · {boLabel(e().title)}</span> {e().title.replace(/^[^:]+:\s*/, "").replace(/\s*\(BO\d\)/i, "")}
          </div>

          <div class="stake-bar">
            <label class="stake">
              <span>Stake · USD</span>
              <input
                type="number"
                min="1"
                step="1"
                value={prefs.stake}
                onInput={(x) => {
                  setPrefs("stake", Number(x.currentTarget.value));
                  persist();
                }}
              />
            </label>
            <div class="presets">
              <For each={prefs.presets}>
                {(v, i) => (
                  <button
                    classList={{ active: prefs.stake === v }}
                    onClick={() => {
                      setPrefs("stake", v);
                      persist();
                    }}
                    title={`Atalho: ${i() + 1}`}
                  >
                    {v}
                  </button>
                )}
              </For>
            </div>
            <select
              class="otype"
              value={prefs.orderType}
              onChange={(x) => {
                setPrefs("orderType", x.currentTarget.value as "FAK" | "FOK");
                persist();
              }}
              title="FAK: executa o que der e cancela o resto. FOK: tudo ou nada."
            >
              <option value="FAK">Market (FAK)</option>
              <option value="FOK">Tudo ou nada (FOK)</option>
            </select>
          </div>

          <Show when={!status()?.tradingEnabled}>
            <div class="notice">Modo leitura: ordens reais desligadas (TRADING_ENABLED=0).</div>
          </Show>
          <Show when={market() && !market()!.acceptingOrders}>
            <div class="notice">Mercado não está aceitando ordens.</div>
          </Show>

          <Show when={market()}>
            {(m) => (
              <>
                <div class="ladders" style={{ "--cols": m().assetIds.length }}>
                  <For each={m().assetIds}>
                    {(id, i) => (
                      <Ladder assetId={id} outcome={m().outcomes[i()]} idx={i()} tick={m().tickSize} disabled={!tradable()} />
                    )}
                  </For>
                </div>
                <Holders market={m()} />
                <Positions conditionIds={e().markets.map((x) => x.conditionId)} tick={m().tickSize} />
              </>
            )}
          </Show>
        </article>
      )}
    </Show>
  );
}
