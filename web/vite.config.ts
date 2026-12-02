import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

// Em modo dev, injeta o token local (gerado pelo servidor) no HTML.
const tokenPlugin = (): Plugin => ({
  name: "desk-token",
  apply: "serve",
  transformIndexHtml(html) {
    const p = resolve(__dirname, "../.secrets/desk-token");
    const t = existsSync(p) ? readFileSync(p, "utf8").trim() : "";
    return html.replace("</head>", `<meta name="desk-token" content="${t}"></head>`);
  },
});

export default defineConfig({
  plugins: [solid(), tokenPlugin()],
  server: {
    port: 5173,
    host: "127.0.0.1",
    proxy: {
      "/api": "http://127.0.0.1:8787",
      "/ws": { target: "ws://127.0.0.1:8787", ws: true },
    },
  },
  build: { target: "es2022", cssCodeSplit: false, modulePreload: { polyfill: false } },
});
