// Confirmação dentro da mesa (substitui o confirm() do navegador): cashout, cancelamento e ordens grandes.
// O conteúdo é reativo: a cotação do cashout acompanha o book ao vivo enquanto o modal está aberto.
import { createMemo, For, onCleanup, onMount, Show } from "solid-js";
import { createSignal } from "solid-js";
import "./confirm.css";

export type Tone = "pos" | "neg" | "warn";
export type ConfirmView = {
  hero?: { label: string; value: string; note?: string; tone?: Tone };
  rows?: { k: string; v: string; tone?: Tone; hint?: string }[];
  warn?: string;
  confirm: string;
  /** Sem cotação válida, por exemplo: o botão de confirmar fica desativado. */
  disabled?: boolean;
};
export type ConfirmSpec = {
  title: string;
  subtitle?: string;
  kind?: "primary" | "danger";
  cancel?: string;
  live?: boolean; // mostra "cotação ao vivo"
  view: () => ConfirmView;
};

type Open = ConfirmSpec & { done: (ok: boolean) => void };
const [current, setCurrent] = createSignal<Open | null>(null);
export const confirmOpen = () => !!current();

/** Abre o modal e resolve true se o usuário confirmar. Abrir outro fecha o anterior como "cancelado". */
export function ask(spec: ConfirmSpec): Promise<boolean> {
  current()?.done(false);
  return new Promise((resolve) => {
    const me: Open = {
      ...spec,
      done: (ok) => {
        if (current() === me) setCurrent(null);
        resolve(ok);
      },
    };
    setCurrent(me);
  });
}

function Dialog(props: { c: Open }) {
  const v = createMemo(() => props.c.view());
  let okBtn: HTMLButtonElement | undefined;
  const confirm = () => !v().disabled && props.c.done(true);

  onMount(() => {
    okBtn?.focus();
    // Captura antes dos atalhos da mesa (1–4, M, P, Esc): com o modal aberto, só Enter e Esc valem.
    const onKey = (e: KeyboardEvent) => {
      e.stopImmediatePropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        props.c.done(false);
      } else if (e.key === "Enter") {
        e.preventDefault();
        confirm();
      }
    };
    addEventListener("keydown", onKey, true);
    onCleanup(() => removeEventListener("keydown", onKey, true));
  });

  return (
    <div class="cf-scrim" onMouseDown={(e) => e.target === e.currentTarget && props.c.done(false)}>
      <div class="cf" classList={{ danger: props.c.kind === "danger" }} role="dialog" aria-modal="true" aria-label={props.c.title}>
        <header class="cf-head">
          <div class="cf-titles">
            <h3>{props.c.title}</h3>
            <Show when={props.c.subtitle}>
              <div class="cf-sub">{props.c.subtitle}</div>
            </Show>
          </div>
          <button class="cf-x" title="Fechar (Esc)" onClick={() => props.c.done(false)}>
            ✕
          </button>
        </header>

        <Show when={v().hero}>
          {(h) => (
            <div class="cf-hero">
              <div class="cf-hero-label">
                {h().label}
                <Show when={props.c.live}>
                  <span class="cf-live">● cotação ao vivo</span>
                </Show>
              </div>
              <div class={`cf-hero-value ${h().tone ?? ""}`}>{h().value}</div>
              <Show when={h().note}>
                <div class="cf-hero-note">{h().note}</div>
              </Show>
            </div>
          )}
        </Show>

        <Show when={v().rows?.length}>
          <dl class="cf-rows">
            <For each={v().rows}>
              {(r) => (
                <>
                  <dt>{r.k}</dt>
                  <dd class={r.tone ?? ""} title={r.hint ?? ""}>
                    {r.v}
                  </dd>
                </>
              )}
            </For>
          </dl>
        </Show>

        <Show when={v().warn}>
          <div class="cf-warn">{v().warn}</div>
        </Show>

        <footer class="cf-actions">
          <button class="cf-btn" onClick={() => props.c.done(false)}>
            {props.c.cancel ?? "Cancelar"}
          </button>
          <span class="grow" />
          <button ref={okBtn} class="cf-btn cf-ok" disabled={v().disabled} onClick={confirm}>
            {v().confirm}
          </button>
        </footer>
        <div class="cf-keys">Enter confirma · Esc fecha</div>
      </div>
    </div>
  );
}

export function ConfirmHost() {
  return <Show when={current()} keyed>{(c) => <Dialog c={c} />}</Show>;
}
