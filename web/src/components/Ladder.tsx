import { createMemo, Index, Show } from "solid-js";
import { bestBid, topAsks, useBook } from "../marketWs";
import { fCents, fOdd, fUsd } from "../format";
import { buy, busy } from "../trade";
import { prefs } from "../state";
import { now } from "./clock";

const DEPTH = 8;

export function Ladder(props: { assetId: string; outcome: string; idx: number; tick: number; disabled: boolean }) {
  const book = createMemo(() => {
    const b = useBook(props.assetId);
    const asks = topAsks(b, DEPTH);
    const maxLiq = asks.reduce((m, l) => Math.max(m, l.price * l.size), 1);
    return { asks, maxLiq, bid: bestBid(b), ready: b.ready, updatedAt: b.updatedAt, last: b.lastTrade };
  });
  const age = () => {
    const u = book().updatedAt;
    return u ? Math.max(0, Math.floor((now() - u) / 1000)) : null;
  };
  const side = () => (props.idx === 0 ? "a" : "b");
  const isBusy = () => !!busy()[`buy:${props.assetId}`];

  return (
    <section class={`ladder side-${side()}`}>
      <header class="ladder-head">
        <span class="tag">{props.outcome.length > 3 ? `TIME ${props.idx + 1}` : "LADO"}</span>
        <strong class="ellipsis">{props.outcome}</strong>
      </header>
      <div class="ladder-sub">
        <span class={book().ready ? "live" : "wait"}>{book().ready ? "● ao vivo" : "carregando…"}</span>
        <span class="muted">
          bid {book().bid ? fOdd(book().bid) : "—"} · {age() ?? "–"}s
        </span>
      </div>
      <div class="ladder-cols">
        <span>Odd · preço</span>
        <span>Liquidez $</span>
      </div>
      <div class="rows">
        <Index each={book().asks}>
          {(l) => (
            <button
              class="row"
              disabled={props.disabled || isBusy()}
              title={`Comprar $${fUsd(prefs.stake)} aceitando até ${fCents(l().price)}`}
              onClick={() => buy(props.assetId, props.outcome, props.tick, l().price)}
            >
              <span class="bar" style={{ transform: `scaleX(${Math.min(1, (l().price * l().size) / book().maxLiq)})` }} />
              <span class="odd">{fOdd(l().price)}</span>
              <span class="cents">{fCents(l().price)}</span>
              <span class="liq">{fUsd(l().price * l().size)}</span>
            </button>
          )}
        </Index>
        <Show when={book().ready && !book().asks.length}>
          <div class="empty">sem ofertas</div>
        </Show>
      </div>
      <button
        class="buy-best"
        disabled={props.disabled || isBusy() || !book().asks.length}
        onClick={() => buy(props.assetId, props.outcome, props.tick)}
      >
        {isBusy() ? "enviando…" : `Comprar $${fUsd(prefs.stake)} @ ${fOdd(book().asks[0]?.price)}`}
      </button>
    </section>
  );
}
