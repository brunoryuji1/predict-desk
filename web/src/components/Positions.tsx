import { createMemo, For, Show } from "solid-js";
import { account, type DeskPosition } from "../api";
import { bestBid, simulateSell, useBook } from "../marketWs";
import { fOdd, fSigned, fUsd } from "../format";
import { busy, cashout } from "../trade";

function Row(props: { p: DeskPosition; tick: number; live: boolean }) {
  // Valor de cashout ao vivo: simula a venda no book real (quando o book está aberto na mesa).
  const live = createMemo(() => {
    if (!props.live) return null;
    const b = useBook(props.p.assetId);
    if (!b.ready) return null;
    const s = simulateSell(b, props.p.size);
    return { usd: s.usd, bid: bestBid(b), short: s.unfilled > 1e-6 };
  });
  const value = () => live()?.usd ?? props.p.value;
  const pnl = () => value() - props.p.cost;
  const isBusy = () => !!busy()[`sell:${props.p.assetId}`];
  return (
    <tr>
      <td>
        <div class="ellipsis strong">{props.p.outcome}</div>
        <div class="ellipsis muted small" title={props.p.title}>{props.p.title}</div>
      </td>
      <td>{fOdd(props.p.avgPrice)}</td>
      <td>${fUsd(props.p.cost)}</td>
      <td>${fUsd(props.p.size)}</td>
      <td>
        <div>${fUsd(value())}{live()?.short ? "*" : ""}</div>
        <div class={pnl() >= 0 ? "pos small" : "neg small"}>{fSigned(pnl())}</div>
      </td>
      <td>
        <button class="btn" disabled={isBusy() || props.p.redeemable} onClick={() => cashout(props.p, props.tick)}>
          {props.p.redeemable ? "Resgatar" : isBusy() ? "…" : "Cashout"}
        </button>
      </td>
    </tr>
  );
}

/** Posições. Se `conditionIds` vier, filtra para a partida do painel (book ao vivo). */
export function Positions(props: { conditionIds?: string[]; tick?: number; title?: string }) {
  const list = createMemo(() => {
    const ids = props.conditionIds;
    return ids ? account.positions.filter((p) => ids.includes(p.conditionId)) : account.positions;
  });
  return (
    <Show when={list().length}>
      <div class="positions">
        <Show when={props.title}>
          <div class="section-title">{props.title}</div>
        </Show>
        <table>
          <thead>
            <tr>
              <th>Mercado / lado</th>
              <th>Odd</th>
              <th>Custo</th>
              <th>A ganhar</th>
              <th>Atual / P&L</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <For each={list()}>{(p) => <Row p={p} tick={props.tick ?? 0.01} live={!!props.conditionIds} />}</For>
          </tbody>
        </table>
      </div>
    </Show>
  );
}
