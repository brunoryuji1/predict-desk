// "Histórico": as posições compradas em cada dia (Lisboa), agregadas como em "Todas as posições" e no visual das Entradas,
// com quantidade de entradas e odd média. Cabeçalho de cada dia com os totais, para planilhar por print.
import { createMemo, createResource, createSignal, For, Show, type JSX } from "solid-js";
import { account, api, entriesVersion } from "../api";
import { aggregateHistory, type Held, type HistRow } from "../history";
import { fLisbon, fUsd } from "../format";
import { SideCell } from "./Entries";
import { describeSide } from "./Positions";
import "./entries.css";

const RANGES = [7, 30, 90] as const;
const [range, setRange] = createSignal<number>(30); // sobrevive a fechar/abrir a tela

const dayFmt = new Intl.DateTimeFormat("pt-PT", { timeZone: "Europe/Lisbon", weekday: "short", day: "2-digit", month: "2-digit", year: "numeric" });
const fDay = (t: number) => dayFmt.format(new Date(t)).replace(",", "");
const signed = (v: number) => `${v < 0 ? "-" : "+"}$${fUsd(Math.abs(v))}`;

const STATUS_TIP: Record<HistRow["status"], string> = {
  Aberta: "Ainda em carteira: valor atual da posição",
  Ganhou: "Mercado resolvido a favor: valor resgatado",
  Perdeu: "Mercado resolvido contra (ou sem retorno)",
  Cashout: "Cashout durante o jogo: odd e shares vendidas, valor recebido",
  Resgatar: "Ganhou e ainda falta resgatar na Polymarket",
};

function Row(props: { r: HistRow }) {
  const d = createMemo(() => describeSide(props.r.conditionId, props.r.title, props.r.outcome));
  const tone = () => (props.r.pnl >= 0 ? "pos" : "neg");
  const cashout = () => props.r.status === "Cashout";
  return (
    <tr>
      <SideCell label={d().label} title={props.r.title} outcome={props.r.outcome} opp={d().opp} side={cashout() ? "cashout no jogo" : undefined} />
      <td class="hist-n" title={`${props.r.entries} entrada${props.r.entries > 1 ? "s" : ""}${cashout() ? " fechada(s) neste cashout" : " que ficaram até o fim"}`}>{props.r.entries}</td>
      <td title="Odd média de compra, ponderada pelo valor apostado">{props.r.odd > 0 ? fUsd(props.r.odd) : "—"}</td>
      <td
        title={
          props.r.fee > 0.005
            ? `Aposta $${fUsd(props.r.stake)} − taxa $${fUsd(props.r.fee)} = $${fUsd(props.r.net)} líquido. Debitado: $${fUsd(props.r.stake + props.r.fee)} (o P&L usa esse valor).`
            : `Apostado $${fUsd(props.r.stake)} (sem taxa)`
        }
      >
        $ {fUsd(props.r.net)}
      </td>
      <td title={cashout() ? "Shares vendidas no cashout" : ""}>{cashout() ? `${fUsd(props.r.shares)} sh` : `$ ${fUsd(props.r.shares)}`}</td>
      <td class="ent-now" title={cashout() ? `Cashout em ${fLisbon(props.r.sellTime ?? null)} a odd ${fUsd(props.r.sellOdd ?? 0)}: recebido $${fUsd(props.r.ret)}` : STATUS_TIP[props.r.status]}>
        <div class={`hist-st ${props.r.status === "Aberta" ? "" : tone()}`}>
          <Show when={cashout()} fallback={<>{props.r.status} · $ {fUsd(props.r.ret)}</>}>
            Cashout · $ {fUsd(props.r.ret)}
          </Show>
        </div>
        <div class={`ent-pl ${tone()}`}>
          <Show when={cashout()}>
            <span class="hist-sellodd">odd {fUsd(props.r.sellOdd ?? 0)} · </span>
          </Show>
          $ {props.r.pnl < 0 ? "-" : "+"}{fUsd(Math.abs(props.r.pnl))}
        </div>
      </td>
    </tr>
  );
}

export function HistoryView(props: { actions?: JSX.Element }) {
  const [data] = createResource(() => `${range()}|${entriesVersion()}`, (k) => api.history(Number(k.split("|")[0])));
  const days = createMemo(() => {
    const h = data.latest;
    if (!h) return [];
    const held = new Map<string, Held>(account.positions.map((p) => [p.assetId, { size: p.size, value: p.value, redeemable: p.redeemable }]));
    return aggregateHistory(h, held);
  });
  const totals = createMemo(() => days().reduce((t, d) => ({ entries: t.entries + d.entries, net: t.net + d.net, pnl: t.pnl + d.pnl }), { entries: 0, net: 0, pnl: 0 }));

  return (
    <div class="entries hist">
      <div class="ent-head">
        <span class="section-title">Histórico</span>
        <Show when={days().length}>
          <span class="muted">
            {totals().entries} entradas · custo ${fUsd(totals().net)} · <span class={totals().pnl >= 0 ? "pos" : "neg"}>P&amp;L {signed(totals().pnl)}</span>
          </span>
        </Show>
        <span class="grow" />
        <div class="hist-range" role="group" aria-label="Período">
          <For each={RANGES}>
            {(d) => (
              <button class="btn" classList={{ active: range() === d }} onClick={() => setRange(d)}>
                {d} dias
              </button>
            )}
          </For>
        </div>
        {props.actions}
      </div>
      <Show when={data.error}>
        <div class="ent-empty ent-err">Não foi possível carregar o histórico: {String((data.error as Error)?.message ?? data.error)}</div>
      </Show>
      <Show when={data.latest?.truncated}>
        <div class="ent-empty muted">Histórico muito longo: mostrando só a parte mais recente do período.</div>
      </Show>
      <Show
        when={days().length}
        fallback={<div class="ent-empty muted">{data.loading ? "Carregando histórico…" : data.error ? "" : `Nenhuma entrada nos últimos ${range()} dias.`}</div>}
      >
        <table class="ent-table hist-table">
          <thead>
            <tr>
              <th>Mercado / time</th>
              <th>Entradas</th>
              <th>Odd média</th>
              <th>Custo</th>
              <th>A ganhar</th>
              <th>Resultado / P&amp;L</th>
            </tr>
          </thead>
          <For each={days()}>
            {(d) => (
              <tbody>
                <tr class="hist-day">
                  <td colspan="6">
                    <b>{fDay(d.time)}</b>
                    <span class="muted">
                      {" "}
                      · {d.entries} entrada{d.entries > 1 ? "s" : ""} · custo ${fUsd(d.net)} · a ganhar ${fUsd(d.win)} ·{" "}
                    </span>
                    <span class={d.pnl >= 0 ? "pos" : "neg"}>P&amp;L {signed(d.pnl)}</span>
                  </td>
                </tr>
                <For each={d.rows}>{(r) => <Row r={r} />}</For>
              </tbody>
            )}
          </For>
        </table>
      </Show>
    </div>
  );
}
