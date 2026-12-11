import { Icon } from "./components/Icon";
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { account, serverUp, status } from "./api";
import { connState, lagMs, pingMs } from "./marketWs";
import { dismissToast, persist, prefs, setPrefs, toasts, hoverPanel, setStake } from "./state";
import { fUsd } from "./format";
import { Sidebar } from "./components/Sidebar";
import { Panel } from "./components/Panel";
import { Positions } from "./components/Positions";
import { HistoryView } from "./components/History";
import { ConfirmHost } from "./components/Confirm";

function Health() {
  const dot = (ok: boolean | null) => (ok == null ? "dot wait" : ok ? "dot ok" : "dot bad");
  return (
    <div class="health">
      <span title="Servidor local">
        <i class={dot(serverUp())} /> servidor
      </span>
      <span title="Autenticação Polymarket">
        <i class={dot(status() ? status()!.authenticated : null)} /> conta
      </span>
      <span title="WebSocket de mercado (direto da Polymarket) · ping">
        <i class={dot(connState() === "online" ? true : connState() === "offline" ? false : null)} /> book{" "}
        {pingMs() != null ? `${pingMs()}ms` : ""}
      </span>
      <span title="Tempo de ida e volta servidor → CLOB">CLOB {status()?.clobRttMs ?? "–"}ms</span>
      <Show when={lagMs() != null}>
        <span title="Atraso estimado do último evento de book">lag {lagMs()}ms</span>
      </Show>
      <span title="Canal privado de ordens/fills">
        <i class={dot(status() ? status()!.userStream : null)} /> fills
      </span>
      <Show when={status()}>
        <span class={status()!.tradingEnabled ? "trading on" : "trading off"}>
          {status()!.tradingEnabled ? "ORDENS LIGADAS" : "SOMENTE LEITURA"}
        </span>
      </Show>
    </div>
  );
}

export function App() {
  const [drawer, setDrawer] = createSignal<"positions" | "history" | null>(null);
  const showPositions = () => drawer() === "positions";
  const showHistory = () => drawer() === "history";
  const toggle = (d: "positions" | "history") => setDrawer((v) => (v === d ? null : d));
  const setShowPositions = (v: boolean | ((v: boolean) => boolean)) => (typeof v === "function" ? toggle("positions") : setDrawer(v ? "positions" : null));

  const setMenu = (v: boolean) => {
    setPrefs("menuOpen", v);
    persist();
  };

  // Atalhos: 1–5 = preset de stake da mesa sob o mouse. M abre/fecha o menu de partidas. P abre as posições, H o histórico. Esc fecha gavetas.
  onMount(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === "INPUT") return;
      const n = Number(e.key);
      if (n >= 1 && n <= prefs.presets.length) {
        const panel = hoverPanel();
        if (panel) setStake(panel, prefs.presets[n - 1]);
      }
      if (e.key === "Escape") {
        setShowPositions(false);
        setMenu(false);
      }
      if (e.key.toLowerCase() === "p") toggle("positions");
      if (e.key.toLowerCase() === "h") toggle("history");
      if (e.key.toLowerCase() === "m") setMenu(!prefs.menuOpen);
    };
    addEventListener("keydown", onKey);
    onCleanup(() => removeEventListener("keydown", onKey));
  });

  return (
    <div class="app">
      <header class="topbar">
        <div class="top-left">
          <button
            class="menu-btn"
            classList={{ active: prefs.menuOpen }}
            onClick={() => setMenu(!prefs.menuOpen)}
            title="Partidas (atalho: M)"
            aria-label="Abrir menu de partidas"
          >
            <Icon name="menu" size={16} />
          </button>
          <div class="brand">
            <span class="logo-mark">⌁</span> predict <span class="tab">Mesa</span>
          </div>
        </div>
        <div class="money">
          <div>
            <small>Portfólio</small>
            <b>US$ {fUsd(account.portfolio + account.cash)}</b>
          </div>
          <div>
            <small>Caixa</small>
            <b>US$ {fUsd(account.cash)}</b>
          </div>
          <button class="btn btn-positions" classList={{ active: showPositions() }} onClick={() => setShowPositions((v) => !v)} title="Posições abertas (atalho: P)">
            Posições <span class="count">{account.positions.length}</span>
          </button>
          <button class="btn btn-positions" classList={{ active: showHistory() }} onClick={() => toggle("history")} title="Histórico por dia (atalho: H)">
            Histórico
          </button>
        </div>
        <Health />
      </header>
      <Show when={status()?.error}>
        <div class="banner">Conta: {status()!.error}</div>
      </Show>
      <div class="body">
        <Show when={prefs.menuOpen}>
          <div class="menu-scrim" onClick={() => setMenu(false)} />
          <Sidebar />
        </Show>
        <main class="desk">
          <For each={prefs.desk} fallback={
              <div class="empty-desk">
                <button class="btn" onClick={() => setMenu(true)}>☰ Escolher partidas</button>
              </div>
            }>
            {(d) => <Panel eventId={d.eventId} marketId={d.marketId} />}
          </For>
        </main>
      </div>
      <Show when={showPositions()}>
        <div class="drawer">
          <Positions
            onAdded={() => setShowPositions(false)}
            actions={
              <button class="icon icon-close" onClick={() => setShowPositions(false)} title="Fechar (P)" aria-label="Fechar posições"><Icon name="close" /></button>
            }
          />
        </div>
      </Show>
      <Show when={showHistory()}>
        <div class="drawer drawer-wide">
          <HistoryView
            actions={
              <button class="icon icon-close" onClick={() => setDrawer(null)} title="Fechar (H)" aria-label="Fechar histórico"><Icon name="close" /></button>
            }
          />
        </div>
      </Show>
      <ConfirmHost />
      <div class="toasts">
        <For each={toasts()}>
          {(t) => (
            <div class={`toast ${t.kind}`} classList={{ sticky: !!t.sticky }}>
              <button class="toast-x" onClick={() => dismissToast(t.id)} title="Fechar" aria-label="Fechar aviso">×</button>
              <b>{t.title}</b>
              <Show when={t.body}>
                <div>{t.body}</div>
              </Show>
              <Show when={t.actions?.length}>
                <div class="toast-actions">
                  <For each={t.actions}>
                    {(a) => (
                      <button class={a.primary ? "primary" : ""} onClick={() => a.run()}>
                        {a.label}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          )}
        </For>
      </div>
    </div>
  );
}
