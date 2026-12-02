import { createResource, For, onCleanup, Show } from "solid-js";
import { api, type DeskMarket } from "../api";
import { fCompact, fOdd } from "../format";

export function Holders(props: { market: DeskMarket }) {
  const [data, { refetch }] = createResource(
    () => props.market.conditionId,
    (id) => api.holders(id),
  );
  const t = setInterval(() => document.visibilityState === "visible" && refetch(), 10_000);
  onCleanup(() => clearInterval(t));

  return (
    <div class="holders">
      <For each={props.market.assetIds}>
        {(assetId, i) => {
          const list = () => data.latest?.[assetId] ?? [];
          const total = () => list().reduce((s, h) => s + (h.value ?? 0), 0);
          return (
            <div class={`holders-col side-${i() === 0 ? "a" : "b"}`}>
              <div class="holders-head">
                <span>
                  Top {list().length}: <b>${fCompact(total())}</b>
                </span>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Holder</th>
                    <th>P/L</th>
                    <th>Shares</th>
                    <th>Odd méd.</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={list()}>
                    {(h, k) => (
                      <tr>
                        <td class="ellipsis" title={h.wallet}>
                          <a href={`https://polymarket.com/profile/${h.wallet}`} target="_blank" rel="noreferrer">
                            {k() + 1}. {h.name}
                          </a>
                        </td>
                        <td class={(h.pnl ?? 0) >= 0 ? "pos" : "neg"}>{h.pnl == null ? "—" : `${h.pnl < 0 ? "−" : ""}$${fCompact(Math.abs(h.pnl))}`}</td>
                        <td>{fCompact(h.amount)}</td>
                        <td>{h.avgPrice ? fOdd(h.avgPrice) : "—"}</td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          );
        }}
      </For>
      <Show when={data.error}>
        <div class="muted small">holders indisponíveis</div>
      </Show>
      <Show when={data.latest && !data.error}>
        <div class="muted small span2">atualiza a cada 10 s</div>
      </Show>
    </div>
  );
}
