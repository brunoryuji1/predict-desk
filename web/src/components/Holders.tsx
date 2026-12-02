import { createResource, For, Index, onCleanup, Show } from "solid-js";
import { api, type DeskMarket, type Holder } from "../api";
import { fK, fOdd } from "../format";

export const MAX_HOLDERS = 6;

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
          const list = () => (data.latest?.[assetId] ?? []).slice(0, MAX_HOLDERS);
          // Sempre 6 linhas: a altura do painel não "pula" quando os holders mudam.
          const rows = () => {
            const l: (Holder | null)[] = list();
            return [...l, ...Array<null>(Math.max(0, MAX_HOLDERS - l.length)).fill(null)];
          };
          const total = () => list().reduce((s, h) => s + (h.value ?? 0), 0);
          return (
            <div class={`holders-col side-${i() === 0 ? "a" : "b"}`}>
              <div class="holders-head">
                Top {list().length}: <b>${fK(total())}</b>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Holder</th>
                    <th>P/L</th>
                    <th>USD</th>
                    <th>Média</th>
                  </tr>
                </thead>
                <tbody>
                  <Index each={rows()}>
                    {(h, k) => (
                      <tr>
                        <Show when={h()} fallback={<td colSpan={4}>&nbsp;</td>}>
                          {(x) => (
                            <>
                              <td class="ellipsis" title={x().wallet}>
                                <a href={`https://polymarket.com/profile/${x().wallet}`} target="_blank" rel="noreferrer">
                                  {k + 1}. {x().name}
                                </a>
                              </td>
                              <td class={(x().pnl ?? 0) >= 0 ? "pos" : "neg"}>
                                {x().pnl == null ? "—" : `${x().pnl! < 0 ? "−" : ""}$${fK(Math.abs(x().pnl!))}`}
                              </td>
                              <td>{x().value == null ? "—" : fK(x().value!)}</td>
                              <td>{x().avgPrice ? fOdd(x().avgPrice) : "—"}</td>
                            </>
                          )}
                        </Show>
                      </tr>
                    )}
                  </Index>
                </tbody>
              </table>
            </div>
          );
        }}
      </For>
      <Show when={data.error}>
        <div class="muted small span2">holders indisponíveis</div>
      </Show>
    </div>
  );
}
