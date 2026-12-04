import { createMemo, createResource, For, Show } from "solid-js";
import { account, api, entriesVersion, events, type DeskPosition } from "../api";
import { MAX_PANELS, openPanel, prefs } from "../state";
import { openEntries } from "../openEntries";
import { Icon } from "./Icon";
import { bestBid, simulateSell, useBook } from "../marketWs";
import { fOdd, fSigned, fUsd } from "../format";
import { cashout, cashoutLocked, cashouts } from "../trade";

/**
 * Taxa de taker ainda "dentro" de cada posição (assetId → USD), pela mesma regra das entradas:
 * compras do histórico menos as vendas (FIFO). A data-api soma a taxa ao custo da posição.
 */
function useFees(conditionIds: () => string[]) {
  const key = () => [...new Set(conditionIds())].sort().join(",") + "|" + entriesVersion();
  const [fees] = createResource(key, async (k) => {
    const ids = k.split("|")[0].split(",").filter(Boolean);
    const out: Record<string, number> = {};
    for (let i = 0; i < ids.length; i += 60) {
      for (const e of openEntries(await api.entries(ids.slice(i, i + 60)))) out[e.assetId] = (out[e.assetId] ?? 0) + (e.fee ?? 0);
    }
    return out;
  });
  return (assetId: string) => fees.latest?.[assetId] ?? 0;
}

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
    for (const e of events) {
      const m = e.markets.find((x) => x.conditionId === props.p.conditionId);
      if (m) return { eventId: e.id, marketId: m.id };
    }
    return null;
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

function Row(props: { p: DeskPosition; tick: number; live: boolean; fee: number; onAdded?: () => void }) {
  // Valor de cashout ao vivo: simula a venda no book real (quando o book está aberto na mesa).
  const live = createMemo(() => {
    if (!props.live) return null;
    const b = useBook(props.p.assetId);
    if (!b.ready) return null;
    const s = simulateSell(b, props.p.size);
    return { usd: s.usd, bid: bestBid(b), short: s.unfilled > 1e-6 };
  });
  const value = () => live()?.usd ?? props.p.value;
  const pnl = () => value() - props.p.cost; // custo da data-api = aposta + taxa (o que saiu da carteira)
  // Mesma regra das entradas: Custo mostrado = aposta − taxa (aposta = custo da data-api − taxa).
  const fee = () => (props.fee > 0.005 ? props.fee : 0);
  const stake = () => props.p.cost - fee();
  const net = () => stake() - fee();
  const isBusy = () => cashoutLocked(`sell:${props.p.assetId}`, props.p.assetId);
  const prog = () => cashouts()[`sell:${props.p.assetId}`];
  return (
    <tr>
      <Show when={!props.live}>
        <td class="pos-add-cell">
          <AddToDesk p={props.p} onAdded={props.onAdded} />
        </td>
      </Show>
      <td>
        <div class="ellipsis strong">{props.p.outcome}</div>
        <div class="ellipsis muted small" title={props.p.title}>{props.p.title}</div>
      </td>
      <td>{fOdd(props.p.avgPrice)}</td>
      <td
        title={
          fee() > 0
            ? `Aposta $${fUsd(stake())} − taxa $${fUsd(fee())} = $${fUsd(net())} líquido. Debitado da carteira: $${fUsd(props.p.cost)} (o P&L usa esse valor).`
            : `Apostado $${fUsd(props.p.cost)} (sem taxa)`
        }
      >
        ${fUsd(net())}
      </td>
      <td>${fUsd(props.p.size)}</td>
      <td>
        <div>${fUsd(value())}{live()?.short ? "*" : ""}</div>
        <div class={pnl() >= 0 ? "pos small" : "neg small"}>{fSigned(pnl())}</div>
      </td>
      <td>
        <button class="btn" disabled={isBusy() || props.p.redeemable} onClick={() => cashout(props.p, props.tick)}>
          {props.p.redeemable ? "Resgatar" : prog()?.phase === "selling" ? `${fUsd(prog()!.sold)}/${fUsd(prog()!.total)}` : isBusy() ? "…" : "Cashout"}
        </button>
      </td>
    </tr>
  );
}

/** Posições. Se `conditionIds` vier, filtra para a partida do painel (book ao vivo). */
export function Positions(props: { conditionIds?: string[]; tick?: number; title?: string; onAdded?: () => void }) {
  const list = createMemo(() => {
    const ids = props.conditionIds;
    return ids ? account.positions.filter((p) => ids.includes(p.conditionId)) : account.positions;
  });
  const feeOf = useFees(() => list().map((p) => p.conditionId));
  return (
    <Show when={list().length}>
      <div class="positions">
        <Show when={props.title}>
          <div class="section-title">{props.title}</div>
        </Show>
        <table>
          <thead>
            <tr>
              <Show when={!props.conditionIds}>
                <th />
              </Show>
              <th>Mercado / lado</th>
              <th>Odd</th>
              <th>Custo</th>
              <th>A ganhar</th>
              <th>Atual / P&L</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <For each={list()}>{(p) => <Row p={p} tick={props.tick ?? 0.01} live={!!props.conditionIds} fee={feeOf(p.assetId)} onAdded={props.onAdded} />}</For>
          </tbody>
        </table>
      </div>
    </Show>
  );
}
