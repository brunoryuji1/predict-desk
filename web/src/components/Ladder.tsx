import { createMemo, Index, Show } from "solid-js";
import { bestAsk, bestBid, topAsks, topBids, useBook, type Level } from "../marketWs";
import { fCents, fOdd, fUsd } from "../format";
import { buy, busy, cancelOrders, placeLimit } from "../trade";
import { openOrders } from "../api";
import { now } from "./clock";

// Market: compra a mercado varrendo as ofertas de venda (asks).
// Limit: ordem que fica no book nos níveis de compra (bids), entrando na fila daquele preço.
export const DEPTH = { market: 8, limit: 15 } as const;

const key = (p: number) => p.toFixed(4);

export function Ladder(props: { assetId: string; outcome: string; idx: number; tick: number; mode: "market" | "limit"; stake: number; disabled: boolean }) {
  const limit = () => props.mode === "limit";
  const book = createMemo(() => {
    const b = useBook(props.assetId);
    const levels: Level[] = limit() ? topBids(b, DEPTH.limit) : topAsks(b, DEPTH.market);
    const maxLiq = levels.reduce((m, l) => Math.max(m, l.price * l.size), 1);
    return { levels, maxLiq, bid: bestBid(b), ask: bestAsk(b), ready: b.ready, updatedAt: b.updatedAt };
  });
  // Minhas ordens abertas neste lado, somadas por preço (USD ainda no book).
  const mine = createMemo(() => {
    const m = new Map<string, number>();
    let n = 0;
    for (const o of openOrders()) {
      if (o.assetId !== props.assetId || o.side !== "BUY" || o.remaining <= 0) continue;
      n++;
      m.set(key(o.price), (m.get(key(o.price)) ?? 0) + o.remaining * o.price);
    }
    return { byPrice: m, count: n };
  });
  const age = () => {
    const u = book().updatedAt;
    return u ? Math.max(0, Math.floor((now() - u) / 1000)) : null;
  };
  const side = () => (props.idx === 0 ? "a" : "b");
  const buying = () => !!busy()[`buy:${props.assetId}`];
  const canceling = () => !!busy()[`cancel:${props.assetId}`];
  const rowBusy = (price: number) => (limit() ? !!busy()[`limit:${props.assetId}:${price}`] : buying());

  const onRow = (price: number) =>
    limit()
      ? placeLimit(props.assetId, props.outcome, price, props.stake)
      : buy(props.assetId, props.outcome, props.tick, props.stake, price);

  return (
    <section class={`ladder side-${side()}`} classList={{ "mode-limit": limit() }}>
      <header class="ladder-head">
        <span class="tag">{/^(yes|no|over|under|sim|não)$/i.test(props.outcome) ? "LADO" : `TIME ${props.idx + 1}`}</span>
        <strong class="ellipsis">{props.outcome}</strong>
        <span class="grow" />
        <span class="age muted" title="Segundos desde a última atualização do book">{age() ?? "–"}s</span>
      </header>
      <div class="ladder-sub">
        <span class={book().ready ? "live" : "wait"}>{book().ready ? "● ao vivo" : "carregando…"}</span>
        <Show
          when={mine().count}
          fallback={<span class="muted">{limit() ? `ask ${fOdd(book().ask)}` : `bid ${fOdd(book().bid)}`}</span>}
        >
          <button
            class="link-btn"
            disabled={canceling()}
            title="Cancelar todas as minhas ordens limite deste lado"
            onClick={() => cancelOrders({ assetId: props.assetId }, `Ordens de ${props.outcome}`)}
          >
            {canceling() ? "cancelando…" : `✕ minhas (${mine().count})`}
          </button>
        </Show>
      </div>
      <div class="ladder-cols">
        <span>{limit() ? "Odd limit" : "Odd de compra"}</span>
        <span>{limit() ? "No book $" : "Liquidez $"}</span>
      </div>
      <div class="rows" style={{ "--depth": limit() ? DEPTH.limit : DEPTH.market }}>
        <Index each={book().levels}>
          {(l) => {
            const my = () => mine().byPrice.get(key(l().price));
            return (
              <button
                class="row"
                classList={{ mine: !!my() }}
                disabled={props.disabled || rowBusy(l().price)}
                title={
                  limit()
                    ? `Ordem limite: comprar $${fUsd(props.stake)} a ${fCents(l().price)} (fica no book)`
                    : `Comprar $${fUsd(props.stake)} aceitando até ${fCents(l().price)}`
                }
                onClick={() => onRow(l().price)}
              >
                <span class="bar" style={{ transform: `scaleX(${Math.min(1, (l().price * l().size) / book().maxLiq)})` }} />
                <span class="odd">{fOdd(l().price)}</span>
                <span class="cents">{fCents(l().price)}</span>
                <Show when={my()}>
                  <span class="my" title="Minha ordem neste preço">meu ${fUsd(my()!)}</span>
                </Show>
                <span class="liq">{fUsd(l().price * l().size)}</span>
              </button>
            );
          }}
        </Index>
        <Show when={book().ready && !book().levels.length}>
          <div class="empty">{limit() ? "sem ordens de compra" : "sem ofertas"}</div>
        </Show>
      </div>
      <Show
        when={limit()}
        fallback={
          <button
            class="buy-best"
            disabled={props.disabled || buying() || book().ask == null}
            onClick={() => buy(props.assetId, props.outcome, props.tick, props.stake)}
          >
            {buying() ? "enviando…" : `Comprar $${fUsd(props.stake)} @ ${fOdd(book().ask)}`}
          </button>
        }
      >
        <button
          class="buy-best"
          disabled={props.disabled || book().bid == null || rowBusy(book().bid ?? -1)}
          title="Entra na fila do melhor preço de compra"
          onClick={() => book().bid != null && placeLimit(props.assetId, props.outcome, book().bid!, props.stake)}
        >
          {`Limit $${fUsd(props.stake)} @ ${fOdd(book().bid)}`}
        </button>
      </Show>
    </section>
  );
}
