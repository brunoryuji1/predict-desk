// Ícones de traço (SVG inline, 16×16, cor = currentColor). Substituem os glifos de texto (☰ ✕ ↗ + ◉),
// que mudam de tamanho e alinhamento conforme a fonte do Windows. Sem dependências e sem custo de render.

const PATHS = {
  menu: "M2.5 4.5h11M2.5 8h11M2.5 11.5h11",
  close: "M4 4l8 8M12 4l-8 8",
  external: "M9.5 2.5h4v4M13.5 2.5L7.5 8.5M12 9.5v3a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3",
  plus: "M8 3v10M3 8h10",
  // "localizar": mira — a partida já está na mesa, clicar mostra onde.
  locate: "M8 1.5v2.5M8 12v2.5M1.5 8H4M12 8h2.5M8 5.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5",
  grip: "M6 3.5h.01M10 3.5h.01M6 8h.01M10 8h.01M6 12.5h.01M10 12.5h.01",
} as const;

export type IconName = keyof typeof PATHS;

export function Icon(props: { name: IconName; size?: number; weight?: number }) {
  const s = () => props.size ?? 14;
  return (
    <svg
      class="ico"
      width={s()}
      height={s()}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width={props.name === "grip" ? 2.4 : (props.weight ?? 1.6)}
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[props.name]} />
    </svg>
  );
}
