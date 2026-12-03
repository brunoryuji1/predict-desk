import { createResource, For, Index, onCleanup, Show } from "solid-js";
import { api, type DeskMarket, type Holder, type HolderGroup } from "../api";
import { fK, fLisbon, fLisbonTime, fOdd, fUsd, sameLisbonDay } from "../format";
import "./holders.css";

export const MAX_HOLDERS = 6;


const money = (v: number | null | undefined) => (v == null ? "—" : `$${fK(v)}`);
const signed = (v: number | null | undefined) => (v == null ? "—" : `${v < 0 ? "−" : "+"}$${fK(Math.abs(v))}`);

function buyTime(ts: number) {
  const d = new Date(ts);
  return sameLisbonDay(d, new Date()) ? fLisbonTime(d) : fLisbon(d).replace(",", "");
}

export function Holders(props: { market: DeskMarket }) {
  const [data, { refetch }] = createResource(
    () => props.market.conditionId,
    (id) => api.holders(id),
  );
  const t = setInterval(() => document.visibilityState === "visible" && refetch(), 10_000);
  onCleanup(() => clearInterval(t));

  return (
    <div class="holders hx">
      <For each={props.market.assetIds}>
        {(assetId, i) => {
          const group = (): HolderGroup | undefined => {
            const g = data.latest?.[assetId] as HolderGroup | Holder[] | undefined;
            return g && !Array.isArray(g) ? g : undefined;
          };
          const list = () => (group()?.top ?? []).slice(0, MAX_HOLDERS);
          // Sempre 6 linhas: a altura do painel não "pula" quando os holders mudam.
          const rows = () => {
            const l: (Holder | null)[] = list();
            return [...l, ...Array<null>(Math.max(0, MAX_HOLDERS - l.length)).fill(null)];
          };
          const topLabel = () => `Top ${MAX_HOLDERS}${group()?.topPartial ? " parcial" : ""}`;
          const totalLabel = () => (group()?.totalPartial ? "Total parcial" : "Total geral");
          const totalTitle = () => {
            const g = group();
            if (!g) return "";
            if (g.total == null) return "Total geral indisponível";
            const base = `${fUsd(g.total)} USD de custo${g.totalCount ? ` em ${g.totalCount} holders` : ""}`;
            return g.totalPartial ? `${base}. Parcial: há holders sem custo confiável ou a lista foi truncada.` : base;
          };
          return (
            <div class={`holders-col side-${i() === 0 ? "a" : "b"}`}>
              <div class="hx-head">
                <span
                  title={group()?.topPartial ? "Parcial: algum holder do Top 6 não tem custo confiável" : "Custo das shares em posição do Top 6"}
                >
                  {topLabel()}: <b>{money(group()?.topTotal)}</b>
                </span>
                <span class="hx-total" title={totalTitle()}>
                  <Show when={group()?.total != null} fallback={<>Total geral: <b>—</b></>}>
                    {totalLabel()}: <b>{money(group()?.total)}</b>
                  </Show>
                </span>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Holder</th>
                    <th title="P/L de todo o histórico do perfil na Polymarket (gráfico Profit/Loss · ALL)">P/L ALL</th>
                    <th title="Quanto o holder apostou neste lado (custo das shares que ainda tem)">USD</th>
                    <th title="Odd média das compras (shares ÷ valor apostado)">Média</th>
                    <th title="Última compra deste time neste mercado (hora de Lisboa)">Últ. compra</th>
                  </tr>
                </thead>
                <tbody>
                  <Index each={rows()}>
                    {(h, k) => (
                      <tr>
                        <Show when={h()} fallback={<td colSpan={5}>&nbsp;</td>}>
                          {(x) => (
                            <>
                              <td class="ellipsis" title={`${x().name} · ${x().wallet}`}>
                                <a href={`https://polymarket.com/profile/${x().wallet}`} target="_blank" rel="noreferrer">
                                  <span class="hx-rank">{k + 1}</span>
                                  {x().name}
                                </a>
                              </td>
                              <td
                                class={x().pnl == null ? "muted" : x().pnl! >= 0 ? "pos" : "neg"}
                                title={x().pnl == null ? "P/L do perfil indisponível" : `P/L ALL do perfil: ${x().pnl! < 0 ? "−" : ""}$${fUsd(Math.abs(x().pnl!))}`}
                              >
                                {signed(x().pnl)}
                              </td>
                              <td title={x().cost == null ? "Sem custo confiável" : `Apostou $${fUsd(x().cost!)}`}>
                                {x().cost == null ? "—" : fK(x().cost!)}
                              </td>
                              <td>{fOdd(x().avgPrice)}</td>
                              <td
                                class="hx-buy"
                                title={
                                  x().lastBuy
                                    ? `${fLisbon(x().lastBuy!.ts)} · ${fK(x().lastBuy!.size)} shares @ ${fOdd(x().lastBuy!.price)}`
                                    : "Última compra indisponível"
                                }
                              >
                                <Show when={x().lastBuy} fallback={<span class="muted">—</span>}>
                                  {(b) => (
                                    <>
                                      <span class="hx-buy-t">{buyTime(b().ts)}</span>
                                      <span class="hx-buy-o">@ {fOdd(b().price)}</span>
                                    </>
                                  )}
                                </Show>
                              </td>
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
