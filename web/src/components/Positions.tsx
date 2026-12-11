// "Todas as posições": uma linha por posição (odd média, custo e a ganhar somados), no mesmo visual e colunas das Entradas da mesa
// (Mercado / time | Odds | Custo | A ganhar | Atual / P&L | Cashout), para planilhar por print sem reorganizar nada.
import { createEffect, createMemo, createResource, For, on, onCleanup, Show, type JSX } from "solid-js";
import { account, api, entriesVersion, events, type DeskEvent, type DeskMarket, type DeskPosition } from "../api";
import { MAX_PANELS, openPanel, prefs } from "../state";
import { openEntries, StableOrder } from "../openEntries";
import { Icon } from "./Icon";
import { bestBid, subscribe, useBook } from "../marketWs";
import { fCents, fOdd, fUsd } from "../format";
import { cashout, cashoutLocked, cashouts } from "../trade";
import { buttonText, CashoutStatus, opponentOf, SideCell } from "./Entries";
import { parseTitle } from "../titles";
import "./entries.css";

type EntryInfo = { fee: number; first: number; count: number };

/**
 * Por posição (assetId), a partir das entradas ainda em carteira (mesma regra do rodapé da mesa):
 * taxa de taker ainda "dentro" (a data-api soma a taxa ao custo), data da primeira compra e quantas entradas compõem a média.
 */
function useEntryInfo(conditionIds: () => string[]) {
  const key = () => [...new Set(conditionIds())].sort().join(",") + "|" + entriesVersion();
  const [info] = createResource(key, async (k) => {
    const ids = k.split("|")[0].split(",").filter(Boolean);
    const out: Record<string, EntryInfo> = {};
    for (let i = 0; i < ids.length; i += 60) {
      for (const e of openEntries(await api.entries(ids.slice(i, i + 60)))) {
        const o = (out[e.assetId] ??= { fee: 0, first: Infinity, count: 0 });
        o.fee += e.fee ?? 0;
        o.first = Math.min(o.first, e.time);
        o.count++;
      }
    }
    return out;
  });
  return (assetId: string): EntryInfo | undefined => info.latest?.[assetId];
}

/** Partida e mercado da posição no catálogo da mesa (se a partida ainda estiver listada). */
function findMarket(conditionId: string): { ev: DeskEvent; m: DeskMarket } | null {
  for (const ev of events) {
    const m = ev.markets.find((x) => x.conditionId === conditionId);
    if (m) return { ev, m };
  }
  return null;
}

/** Rótulo do mercado e "vs adversário" no formato das Entradas (também usado no Histórico). */
export function describeSide(conditionId: string, title: string, outcome: string): { label: string; opp: string } {
  const f = findMarket(conditionId);
  if (f) {
    const opp = opponentOf(f.ev, f.m, outcome);
    const t = f.ev.teams;
    return { label: f.m.group, opp: opp ? `vs ${opp}` : t.length >= 2 ? `${t[0].name} x ${t[1].name}` : "" };
  }
  const { label, teams } = parseTitle(title);
  const norm = (s: string) => s.trim().toLowerCase();
  const i = teams.findIndex((t) => norm(t) === norm(outcome));
  return { label, opp: i >= 0 ? `vs ${teams[1 - i]}` : teams.length === 2 ? `${teams[0]} x ${teams[1]}` : "" };
}
const describe = (p: DeskPosition) => describeSide(p.conditionId, p.title, p.outcome);

/** Destaca a mesa da partida (rola até ela e pisca a borda). */
export function focusPanel(eventId: string) {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(`article.panel[data-event="${CSS.escape(eventId)}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    el.classList.remove("flash");
    void el.offsetWidth; // reinicia a animação
    el.classList.add("flash");
  });
}

/** Botão "+": coloca a partida da posição na mesa (no mercado da posição) ou, se já estiver, foca a mesa existente. */
function AddToDesk(props: { p: DeskPosition; onAdded?: () => void }) {
  const found = createMemo(() => {
    const f = findMarket(props.p.conditionId);
    return f ? { eventId: f.ev.id, marketId: f.m.id } : null;
  });
  const onDesk = () => !!found() && prefs.desk.some((d) => d.eventId === found()!.eventId);
  const title = () =>
    !found()
      ? "Partida fora do catálogo da mesa (encerrada ou de outra modalidade)"
      : onDesk()
        ? "Já está na mesa: mostrar a mesa (abre o mercado desta posição)"
        : prefs.desk.length >= MAX_PANELS
          ? `Colocar na mesa (mesa cheia: substitui a última das ${MAX_PANELS})`
          : "Colocar esta partida na mesa para acompanhar as odds";
  return (
    <button
      class="icon pos-add"
      classList={{ on: onDesk() }}
      disabled={!found()}
      title={title()}
      aria-label={title()}
      onClick={() => {
        const f = found();
        if (!f) return;
        openPanel(f.eventId, f.marketId); // já na mesa: só troca para o mercado desta posição, sem duplicar
        props.onAdded?.();
        focusPanel(f.eventId);
      }}
    >
      <Icon name={onDesk() ? "locate" : "plus"} size={onDesk() ? 14 : 13} weight={onDesk() ? 1.5 : 1.8} />
    </button>
  );
}

/** Números de uma posição, iguais aos das Entradas: Custo = aposta − taxa; Atual = shares × melhor bid; P&L sobre o que saiu da carteira. */
function figures(p: DeskPosition, info: EntryInfo | undefined) {
  const fee = info && info.fee > 0.005 ? info.fee : 0;
  const stake = p.cost - fee; // custo da data-api = aposta + taxa
  const b = useBook(p.assetId);
  const bid = b.ready ? bestBid(b) : null;
  const value = bid != null ? p.size * bid : p.value;
  return { fee, stake, net: stake - fee, bid, value, pnl: value - p.cost };
}

function Row(props: { p: DeskPosition; info: EntryInfo | undefined; onAdded?: () => void }) {
  const f = createMemo(() => figures(props.p, props.info));
  const d = createMemo(() => describe(props.p));
  const tick = () => findMarket(props.p.conditionId)?.m.tickSize ?? 0.01;
  const key = () => `sell:${props.p.assetId}`;
  const isBusy = () => cashoutLocked(key(), props.p.assetId);
  const prog = () => cashouts()[key()];
  const tone = () => (f().pnl >= 0 ? "pos" : "neg");
  const n = () => props.info?.count ?? 0;
  return (
    <tr>
      <td class="pos-add-cell">
        <AddToDesk p={props.p} onAdded={props.onAdded} />
      </td>
      <SideCell label={d().label} title={props.p.title} outcome={props.p.outcome} opp={d().opp} time={props.info ? props.info.first : null} />
      <td title={`Odd média${n() > 1 ? ` de ${n()} entradas` : ""} · ${fCents(props.p.avgPrice)}`}>{fOdd(props.p.avgPrice)}</td>
      <td
        title={
          f().fee > 0
            ? `Aposta $${fUsd(f().stake)} − taxa $${fUsd(f().fee)} = $${fUsd(f().net)} líquido. Debitado da carteira: $${fUsd(props.p.cost)} (o P&L usa esse valor).`
            : `Apostado $${fUsd(props.p.cost)} (sem taxa)`
        }
      >
        $ {fUsd(f().net)}
      </td>
      <td>$ {fUsd(props.p.size)}</td>
      <td class="ent-now" title={f().bid != null ? `Preço atual ${fCents(f().bid!)} (melhor bid)` : `Preço atual ${fCents(props.p.currentPrice)} (preço da conta)`}>
        <div class={tone()}>
          $ {fUsd(f().value)}
          {f().bid == null ? "*" : ""}
        </div>
        <div class={`ent-pl ${tone()}`}>$ {f().pnl < 0 ? "-" : "+"}{fUsd(Math.abs(f().pnl))}</div>
      </td>
      <td class="ent-co">
        <button
          class="btn ent-btn"
          classList={{ running: isBusy() }}
          disabled={isBusy() || props.p.redeemable}
          title={props.p.redeemable ? "Mercado resolvido: resgate na Polymarket" : "Cotar e vender a posição inteira"}
          onClick={() => cashout(props.p, tick())}
        >
          {props.p.redeemable ? "Resgatar" : buttonText(prog(), isBusy())}
        </button>
        <Show when={prog()}>{(p) => <CashoutStatus p={p()} />}</Show>
      </td>
    </tr>
  );
}

const order = new StableOrder(); // lugar fixo de cada linha (sobrevive a fechar/abrir a tela)

/** Todas as posições da conta, agregadas por lado, no visual das Entradas. */
export function Positions(props: { onAdded?: () => void; actions?: JSX.Element }) {
  const info = useEntryInfo(() => account.positions.map((p) => p.conditionId));
  const list = createMemo(() => order.sort(account.positions, (p) => p.assetId, (p) => info(p.assetId)?.first ?? p.lastAt ?? 0));

  // Books ao vivo das posições enquanto a tela está aberta: Atual / P&L usa o melhor bid, como nas Entradas.
  const assetKey = createMemo(() => [...new Set(account.positions.map((p) => p.assetId))].sort().join(","));
  createEffect(
    on(assetKey, (k) => {
      if (!k) return;
      onCleanup(subscribe(k.split(",")));
    }),
  );

  const totals = createMemo(() => {
    let cost = 0, win = 0, value = 0, paid = 0;
    for (const p of list()) {
      const f = figures(p, info(p.assetId));
      cost += f.net;
      win += p.size;
      value += f.value;
      paid += p.cost;
    }
    return { cost, win, pnl: value - paid };
  });

  return (
    <div class="entries pos-all">
      <div class="ent-head">
        <span class="section-title">Todas as posições</span>
        <Show when={list().length}>
          <span class="muted">
            {list().length} · custo ${fUsd(totals().cost)} · a ganhar ${fUsd(totals().win)} ·{" "}
            <span class={totals().pnl >= 0 ? "pos" : "neg"}>P&amp;L {totals().pnl < 0 ? "-" : "+"}${fUsd(Math.abs(totals().pnl))}</span>
          </span>
        </Show>
        <span class="grow" />
        {props.actions}
      </div>
      <Show when={list().length} fallback={<div class="ent-empty muted">Nenhuma posição aberta.</div>}>
        <table class="ent-table">
          <thead>
            <tr>
              <th />
              <th>Mercado / time</th>
              <th>Odds</th>
              <th>Custo</th>
              <th>A ganhar</th>
              <th>Atual / P&amp;L</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <For each={list()}>{(p) => <Row p={p} info={info(p.assetId)} onAdded={props.onAdded} />}</For>
          </tbody>
        </table>
      </Show>
    </div>
  );
}
