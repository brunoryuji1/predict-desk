// Rodapé da mesa: entradas individuais (cada compra) de TODOS os mercados da partida, ordens abertas e cashout por entrada.
// Não depende do mercado selecionado nem do modo Market/Limit: trocar um ou outro não esconde nem cancela nada.
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { account, api, entriesVersion, openOrders, status, type DeskEntry, type DeskEvent, type DeskMarket, type OpenOrder } from "../api";
import { bestAsk, bestBid, subscribe, useBook } from "../marketWs";
import { fCents, fLisbon, fLisbonTime, fOdd, fSigned, fUsd, sameLisbonDay } from "../format";
import { busy, cancelOrders, cashoutEntry, cashoutLocked, cashouts, claims, soldAt, type CashoutProgress } from "../trade";
import { openEntries, StableOrder } from "../openEntries";
import "./entries.css";

// Cache por partida (sobrevive a remontagens do painel: a lista nunca "pisca" vazia).
const cache = new Map<string, DeskEntry[]>();
const seenCids = new Map<string, Set<string>>(); // eventId → conditionIds já vistos nesta sessão
// Lugar fixo de cada linha por partida (sobrevive a remontagens): nada reordena por lucro, horário ou fonte do dado.
const entryOrder = new Map<string, StableOrder>();
const orderOrder = new Map<string, StableOrder>();
function orderOf(m: Map<string, StableOrder>, k: string) {
  let o = m.get(k);
  if (!o) m.set(k, (o = new StableOrder()));
  return o;
}
const REFRESH_MS = 30_000;

/** Custo mostrado na mesa: aposta menos a taxa de taker (pedido do Bruno, para conta rápida de cabeça). */
const netCost = (e: DeskEntry) => e.cost - (e.fee ?? 0);

function marketOf(ev: DeskEvent, conditionId: string): DeskMarket | undefined {
  return ev.markets.find((m) => m.conditionId === conditionId);
}

/** Data de Lisboa com ano: "03/12/2026". */
const lisDate = new Intl.DateTimeFormat("pt-PT", { timeZone: "Europe/Lisbon", day: "2-digit", month: "2-digit", year: "numeric" });
export const fWhen = (t: number) => lisDate.format(new Date(t));

/** createdAt da CLOB: epoch em segundos/ms (string) ou ISO. */
function orderTime(c: string | number | null | undefined): number | null {
  if (c == null || c === "") return null;
  const n = Number(c);
  if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
  const t = Date.parse(String(c));
  return Number.isFinite(t) ? t : null;
}

/** Adversário do lado comprado: o outro time da partida (vale também para handicap/totais quando o lado é um time). */
export function opponentOf(ev: DeskEvent, m: DeskMarket | undefined, outcome: string): string | null {
  const norm = (s: string) => s.trim().toLowerCase();
  const teams = ev.teams.length >= 2 ? ev.teams.map((t) => t.name) : (m?.outcomes ?? []);
  const i = teams.findIndex((t) => norm(t) === norm(outcome));
  // Over/Under, Sim/Não…: sem adversário único; a célula mostra o confronto inteiro.
  return i >= 0 && teams.length === 2 ? teams[1 - i] : null;
}

/** Célula "Mercado / time": mercado da previsão, time, vs oponente e data. Também usada em "Todas as posições". */
export function SideCell(props: { label: string; title: string; outcome: string; opp: string; side?: string; time?: number | null }) {
  return (
    <td class="ent-side">
      <div class="ent-mkt ellipsis" title={props.title}>{props.label}</div>
      <div class="ent-team ellipsis">
        {props.outcome}
        <Show when={props.side}>
          <span class="ent-sidetag"> · {props.side}</span>
        </Show>
      </div>
      <div class="ent-opp ellipsis">{props.opp}</div>
      <Show when={props.time !== undefined}>
        <div class="ent-when">{props.time ? fWhen(props.time) : "—"}</div>
      </Show>
    </td>
  );
}

function MarketCell(props: { ev: DeskEvent; m: DeskMarket | undefined; title: string; outcome: string; time?: number | null; side?: string }) {
  const opp = () => opponentOf(props.ev, props.m, props.outcome);
  const matchup = () => (props.ev.teams.length >= 2 ? `${props.ev.teams[0].name} x ${props.ev.teams[1].name}` : null);
  return (
    <SideCell
      label={props.m?.group ?? props.title}
      title={props.title}
      outcome={props.outcome}
      opp={opp() ? `vs ${opp()}` : (matchup() ?? "")}
      side={props.side}
      time={props.time}
    />
  );
}

function EntryRow(props: { e: DeskEntry; ev: DeskEvent }) {
  const m = createMemo(() => marketOf(props.ev, props.e.conditionId));
  const idx = createMemo(() => m()?.assetIds.indexOf(props.e.assetId) ?? -1);
  const tick = () => m()?.tickSize ?? 0.01;
  const pos = createMemo(() => account.positions.find((p) => p.assetId === props.e.assetId));
  const held = () => pos()?.size ?? 0;

  // Preço atual: melhor bid do book ao vivo; sem book, o preço da conta.
  const bid = createMemo(() => {
    const b = useBook(props.e.assetId);
    return b.ready ? bestBid(b) : null;
  });
  const price = () => bid() ?? pos()?.currentPrice ?? null;
  const value = () => (price() != null ? props.e.shares * price()! : null);
  // P&L sobre o que saiu da carteira: valor apostado + taxa.
  const paid = () => props.e.cost + (props.e.fee ?? 0);
  const pnl = () => (value() != null ? value()! - paid() : null);


  const key = () => `sellEntry:${props.e.id}`;
  const isBusy = () => cashoutLocked(key(), props.e.assetId) || cashoutLocked(`sell:${props.e.assetId}`, props.e.assetId);
  const prog = () => cashouts()[key()];
  const redeemable = () => !!pos()?.redeemable;
  const label = () => m()?.group ?? props.e.title;

  return (
    <tr classList={{ "ent-a": idx() === 0, "ent-b": idx() === 1 }}>
      <MarketCell ev={props.ev} m={m()} title={props.e.title} outcome={props.e.outcome} time={props.e.time} />
      <td title={fCents(props.e.price)}>{fOdd(props.e.price)}</td>
      <td
        title={
          props.e.fee
            ? `Aposta $${fUsd(props.e.cost)} − taxa $${fUsd(props.e.fee)} = $${fUsd(netCost(props.e))} líquido. Debitado da carteira: $${fUsd(paid())} (o P&L usa esse valor).`
            : `Apostado $${fUsd(props.e.cost)} (sem taxa)${(props.e.fills ?? 1) > 1 ? ` · ${props.e.fills} execuções da mesma ordem` : ""}`
        }
      >
        $ {fUsd(netCost(props.e))}
      </td>
      <td>$ {fUsd(props.e.shares)}</td>
      <td class="ent-now" title={price() != null ? `Preço atual ${fCents(price()!)}${bid() == null ? " (preço da conta)" : " (melhor bid)"}` : ""}>
        <div class={pnl() == null ? "" : pnl()! >= 0 ? "pos" : "neg"}>
          {value() != null ? `$ ${fUsd(value()!)}` : "—"}
          {bid() == null && value() != null ? "*" : ""}
        </div>
        <div class={`ent-pl ${pnl() == null ? "" : pnl()! >= 0 ? "pos" : "neg"}`}>{pnl() != null ? `$ ${pnl()! < 0 ? "-" : "+"}${fUsd(Math.abs(pnl()!))}` : ""}</div>
      </td>
      <td class="ent-co">
        <button
          class="btn ent-btn"
          classList={{ running: isBusy() }}
          disabled={isBusy() || redeemable()}
          title={redeemable() ? "Mercado resolvido: resgate na Polymarket" : "Cotar e vender esta entrada (limitado ao saldo real em carteira)"}
          onClick={() => cashoutEntry(props.e, held(), tick(), label())}
        >
          {buttonText(prog(), isBusy())}
        </button>
        <Show when={prog()}>{(p) => <CashoutStatus p={p()} />}</Show>
      </td>
    </tr>
  );
}

export function buttonText(p: CashoutProgress | undefined, busy: boolean) {
  if (p?.phase === "checking") return "Conferindo…";
  if (p?.phase === "confirm") return "Confirme…";
  if (p?.phase === "selling") return "Vendendo…";
  if (p?.phase === "settling") return "Confirmando…";
  return busy ? "Aguarde…" : "Cashout";
}

/**
 * Ao lado do botão: vendido / total, quanto falta, saldo real na carteira e status na rede.
 * Passar o mouse mostra o passo a passo com o tempo de cada etapa.
 */
export function CashoutStatus(props: { p: CashoutProgress }) {
  const pct = () => (props.p.total > 0 ? Math.min(100, (props.p.sold / props.p.total) * 100) : 0);
  const left = () => Math.max(0, props.p.total - props.p.sold);
  const tone = () => (props.p.phase === "done" ? "ok" : props.p.phase === "error" ? "bad" : props.p.phase === "partial" ? "warn" : "");
  const moving = () => props.p.phase === "selling" || props.p.phase === "settling" || props.p.phase === "done" || props.p.phase === "partial";
  const tip = () =>
    [`Vendido ${fUsd(props.p.sold)} de ${fUsd(props.p.total)} sh · recebido $${fUsd(props.p.usd)}`, ...(props.p.log ?? [])].join("\n");
  return (
    <div class={`ent-prog ${tone()}`} title={tip()}>
      <Show when={moving()} fallback={<div>{props.p.msg ?? (props.p.phase === "checking" ? "saldo…" : props.p.phase === "confirm" ? "na janela" : "")}</div>}>
        <div class="ent-prog-bar"><i style={{ width: `${pct()}%` }} /></div>
        <div>{fUsd(props.p.sold)} de {fUsd(props.p.total)}</div>
        <div>{props.p.phase === "done" ? `✓ $${fUsd(props.p.usd)}` : `falta ${fUsd(left())}`}</div>
        <Show when={props.p.wallet != null}>
          <div>carteira {fUsd(props.p.wallet!)}</div>
        </Show>
        <Show when={props.p.chain}>
          <div>{props.p.chain!.replace("rede: ", "")}</div>
        </Show>
      </Show>
    </div>
  );
}

function OrderRow(props: { o: OpenOrder; ev: DeskEvent }) {
  const m = createMemo(() => marketOf(props.ev, props.o.conditionId) ?? props.ev.markets.find((x) => x.assetIds.includes(props.o.assetId)));
  const idx = () => m()?.assetIds.indexOf(props.o.assetId) ?? -1;
  const outcome = () => (idx() >= 0 ? m()!.outcomes[idx()] : "?");
  const isBusy = () => !!busy()[`cancel:${props.o.id}`];
  // Um clique no X cancela na hora (sem janela de confirmação).
  const cancel = () => cancelOrders({ orderId: props.o.id }, "Ordem");
  const pct = () => Math.round((props.o.matched / props.o.size) * 100);
  return (
    <tr classList={{ "ent-a": idx() === 0, "ent-b": idx() === 1 }}>
      <MarketCell ev={props.ev} m={m()} title={m()?.question ?? ""} outcome={outcome()} side={props.o.side === "SELL" ? "Venda" : "Compra"} />
      <td title={fCents(props.o.price)}>{fOdd(props.o.price)}</td>
      <td title={`${fUsd(props.o.remaining)} shares a ${fCents(props.o.price)}${orderTime(props.o.createdAt) ? ` · desde ${fLisbon(orderTime(props.o.createdAt)!)}` : ""}`}>US$ {fUsd(props.o.remaining * props.o.price)}</td>
      <td title={props.o.matched > 0 ? `${fUsd(props.o.matched)} de ${fUsd(props.o.size)} sh já executadas` : ""}>
        {props.o.matched > 0 ? `Parcial ${pct()}%` : "Em aberto"}
      </td>
      <td class="ent-x-cell">
        <button class="ent-x" disabled={isBusy()} title="Cancelar esta ordem" aria-label="Cancelar ordem" onClick={cancel}>
          {isBusy() ? "…" : "✕"}
        </button>
      </td>
    </tr>
  );
}

export function Entries(props: { event: DeskEvent }) {
  const ev = () => props.event;
  // Mercados da partida: os listados agora + os que já apareceram antes + os das minhas posições.
  // O catálogo esconde mapas que já fecharam; sem isso, uma compra no "Mapa 1" sumiria do rodapé quando o mapa acabasse.
  const cids = createMemo(() => {
    let seen = seenCids.get(ev().id);
    if (!seen) seenCids.set(ev().id, (seen = new Set()));
    for (const m of ev().markets) seen.add(m.conditionId);
    for (const p of account.positions) if (p.eventSlug && p.eventSlug === ev().slug) seen.add(p.conditionId);
    return [...seen].sort().join(",");
  });
  const [list, setList] = createSignal<DeskEntry[]>(cache.get(ev().id) ?? []);
  const [loaded, setLoaded] = createSignal(cache.has(ev().id));
  const [error, setError] = createSignal<string | null>(null);

  let seq = 0;
  async function load() {
    const ids = cids();
    if (!ids) return;
    const my = ++seq;
    try {
      const fresh = await api.entries(ids.split(","));
      if (my !== seq) return;
      // Reaproveita objetos iguais: as linhas não são recriadas a cada atualização.
      const prev = new Map(list().map((e) => [e.id, e]));
      const data = fresh.map((d) => {
        const p = prev.get(d.id);
        return p && p.shares === d.shares && p.cost === d.cost && p.fee === d.fee && p.price === d.price && p.feeBps === d.feeBps && p.orderId === d.orderId ? p : d;
      });
      cache.set(ev().id, data);
      setList(data);
      setError(null);
    } catch (e) {
      if (my === seq) setError(String((e as Error).message));
    } finally {
      if (my === seq) setLoaded(true);
    }
  }
  // Recarrega ao montar, quando os mercados da partida mudam e a cada fill avisado pelo servidor.
  // Também ao autenticar (após reiniciar o servidor a primeira consulta pode chegar antes do login).
  // Memo: o status chega a cada 5 s como objeto novo; sem isso, cada mesa recarregava as entradas a cada 5 s.
  const authed = createMemo(() => !!status()?.authenticated);
  createEffect(on([cids, entriesVersion, authed], () => load()));
  const timer = setInterval(load, REFRESH_MS);
  onCleanup(() => clearInterval(timer));

  // Books ao vivo de todos os mercados com entradas (inclusive fora do mercado selecionado), dos dois lados.
  const assetKey = createMemo(() => {
    const set = new Set<string>();
    for (const e of list()) {
      const m = marketOf(ev(), e.conditionId);
      if (m) for (const a of m.assetIds) set.add(a);
      else set.add(e.assetId);
    }
    return [...set].sort().join(",");
  });
  createEffect(
    on(assetKey, (key) => {
      if (!key) return;
      const off = subscribe(key.split(","));
      onCleanup(off);
    }),
  );

  const orders = createMemo(() => {
    const cs = new Set(cids().split(","));
    const as = new Set(ev().markets.flatMap((m) => m.assetIds));
    const list = openOrders().filter((o) => o.remaining > 0 && (cs.has(o.conditionId) || as.has(o.assetId)));
    return orderOf(orderOrder, ev().id).sort(list, (o) => o.id, (o) => orderTime(o.createdAt) ?? 0);
  });

  // Só entradas ainda em carteira: some quando o cashout vendeu tudo (na hora) ou quando a conta,
  // atualizada depois da compra, já não tem shares desse lado (vendido em outro lugar).
  // Reaproveita a linha quando nada mudou (linha parcial vira objeto novo a cada cálculo): o botão não é recriado sob o mouse.
  let prevOpen = new Map<string, DeskEntry>();
  const open = createMemo(() => {
    const next = new Map<string, DeskEntry>();
    const out = openEntries(list(), soldAt(), claims()).map((e) => {
      const p = prevOpen.get(e.id);
      const same = !!p && p.shares === e.shares && p.cost === e.cost && p.fee === e.fee && p.price === e.price && p.feeBps === e.feeBps;
      const row = same ? p! : e;
      next.set(e.id, row);
      return row;
    });
    prevOpen = next;
    return orderOf(entryOrder, ev().id).sort(out, (e) => e.id, (e) => e.time);
  });

  const totals = createMemo(() => {
    let cost = 0, win = 0;
    for (const e of open()) {
      cost += netCost(e);
      win += e.shares;
    }
    return { cost, win };
  });

  return (
    <div class="entries">
      <div class="ent-head">
        <span class="section-title">Entradas</span>
        <Show when={open().length}>
          <span class="muted">
            {open().length} · custo ${fUsd(totals().cost)} · a ganhar ${fUsd(totals().win)}
          </span>
        </Show>
        <span class="grow" />
        <Show when={error()}>
          <span class="ent-err" title={error()!}>erro ao atualizar</span>
        </Show>
      </div>
      <Show
        when={open().length}
        fallback={
          <div class="ent-empty muted">
            {error() ? `Não foi possível carregar as entradas: ${error()}` : loaded() ? "Nenhuma entrada em aberto nesta partida." : "Carregando entradas…"}
          </div>
        }
      >
        <table class="ent-table">
          <thead>
            <tr>
              <th>Mercado / time</th>
              <th>Odds</th>
              <th>Custo</th>
              <th>A ganhar</th>
              <th>Atual / P&amp;L</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <For each={open()}>{(e) => <EntryRow e={e} ev={ev()} />}</For>
          </tbody>
        </table>
      </Show>

      <Show when={orders().length}>
        <div class="ent-head ent-orders-head">
          <span class="section-title">Ordens abertas</span>
          <span class="muted">{orders().length}</span>
        </div>
        <table class="ent-table ent-orders">
          <thead>
            <tr>
              <th>Mercado / time</th>
              <th>Odd</th>
              <th>Valor pendente</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            <For each={orders()}>{(o) => <OrderRow o={o} ev={ev()} />}</For>
          </tbody>
        </table>
      </Show>
    </div>
  );
}
