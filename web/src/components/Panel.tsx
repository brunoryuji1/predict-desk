import { Icon } from "./Icon";
import { createEffect, createMemo, For, on, onCleanup, Show } from "solid-js";
import { api, events, status } from "../api";
import { subscribe } from "../marketWs";
import { closePanel, movePanel, openPanel, persist, prefs, setHoverPanel, setPrefs, setStake, stakeOf } from "../state";
import { createSignal } from "solid-js";

// Arrastar e soltar mesas (compartilhado entre painéis).
const [dragId, setDragId] = createSignal<string | null>(null);
const [overId, setOverId] = createSignal<string | null>(null);
import { boLabel, sportLabel } from "../format";
import { Ladder } from "./Ladder";
import { Holders } from "./Holders";
import { Entries } from "./Entries";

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

  const stake = () => stakeOf(props.eventId);
  const mode = () => prefs.panelMode[props.eventId] ?? "market";
  const tradable = () => !!status()?.tradingEnabled && !!market()?.acceptingOrders;

  return (
    <Show
      when={ev()}
      fallback={
        <article class="panel">
          <div class="panel-top">
            <span class="muted">Partida encerrada ou indisponível</span>
            <button class="icon icon-close" onClick={() => closePanel(props.eventId)} title="Fechar" aria-label="Fechar mesa"><Icon name="close" /></button>
          </div>
        </article>
      }
    >
      {(e) => (
        <article
          class="panel"
          data-event={props.eventId}
          classList={{ dragging: dragId() === props.eventId, "drop-target": overId() === props.eventId && dragId() !== props.eventId }}
          onMouseEnter={() => setHoverPanel(props.eventId)}
          onMouseLeave={() => setHoverPanel((h) => (h === props.eventId ? null : h))}
          onDragOver={(x) => {
            if (!dragId()) return;
            x.preventDefault();
            x.dataTransfer!.dropEffect = "move";
            setOverId(props.eventId);
          }}
          onDragLeave={(x) => {
            if (!(x.currentTarget as HTMLElement).contains(x.relatedTarget as Node)) setOverId((o) => (o === props.eventId ? null : o));
          }}
          onDrop={(x) => {
            x.preventDefault();
            const from = dragId();
            if (from) movePanel(from, props.eventId);
            setDragId(null);
            setOverId(null);
          }}
        >
          <div class="panel-top">
            <span
              class="drag-handle"
              draggable={true}
              title="Arraste para reorganizar a mesa"
              onDragStart={(x) => {
                x.dataTransfer!.effectAllowed = "move";
                x.dataTransfer!.setData("text/plain", props.eventId);
                const art = (x.currentTarget as HTMLElement).closest("article");
                if (art) x.dataTransfer!.setDragImage(art, 20, 14);
                setDragId(props.eventId);
              }}
              onDragEnd={() => {
                setDragId(null);
                setOverId(null);
              }}
            >
              <Icon name="grip" />
            </span>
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
            <a class="icon" href={`https://polymarket.com/event/${e().slug}`} target="_blank" rel="noreferrer" title="Abrir na Polymarket" aria-label="Abrir na Polymarket"><Icon name="external" /></a>
            <button class="icon icon-close" onClick={() => closePanel(e().id)} title="Fechar (ordens abertas continuam no book)" aria-label="Fechar mesa"><Icon name="close" /></button>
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
                value={stake()}
                onInput={(x) => setStake(props.eventId, Number(x.currentTarget.value))}
              />
            </label>
            <div class="presets">
              <For each={prefs.presets}>
                {(v, i) => (
                  <button
                    classList={{ active: stake() === v }}
                    onClick={() => setStake(props.eventId, v)}
                    title={`Atalho: ${i() + 1}`}
                  >
                    {v}
                  </button>
                )}
              </For>
            </div>
            <select
              class="otype"
              value={mode() === "limit" ? "LIMIT" : "FAK"}
              onChange={(x) => {
                const v = x.currentTarget.value;
                if (v === "LIMIT") setPrefs("panelMode", props.eventId, "limit");
                else setPrefs("panelMode", props.eventId, "market");
                persist();
              }}
              title="Market: compra a mercado e executa o que houver até a odd clicada. Limit: ordem que fica no book."
            >
              <option value="FAK">Market</option>
              <option value="LIMIT">Limit</option>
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
                      <Ladder assetId={id} outcome={m().outcomes[i()]} idx={i()} tick={m().tickSize} mode={mode()} stake={stake()} minSize={m().minSize ?? 5} disabled={!tradable()} />
                    )}
                  </For>
                </div>
                <Holders market={m()} />
              </>
            )}
          </Show>
          {/* Fora do <Show market>: trocar mercado ou modo não remonta nem limpa as entradas/ordens. */}
          <Entries event={e()} />
        </article>
      )}
    </Show>
  );
}
