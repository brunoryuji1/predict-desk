// Carrega a configuração do .dev.vars na raiz do projeto (nunca versionado).
// Valores secretos NUNCA são logados: use `redact()` ao exibir algo.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");

function parseVars(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

const fileVars = parseVars(resolve(ROOT, ".dev.vars"));
const env = (k: string): string | undefined => process.env[k] ?? fileVars[k] ?? undefined;

function normalizeKey(k: string | undefined): `0x${string}` | undefined {
  if (!k) return undefined;
  return (k.startsWith("0x") ? k : `0x${k}`) as `0x${string}`;
}

export const config = {
  root: ROOT,
  port: Number(env("PORT") ?? 8787),
  host: env("HOST") ?? "127.0.0.1",
  privateKey: normalizeKey(env("POLYMARKET_EMAIL_PRIVATE_KEY") ?? env("POLYMARKET_PRIVATE_KEY")),
  wallet: env("POLYMARKET_WALLET_ADDRESS"),
  relayerKey: env("POLYMARKET_EMAIL_RELAYER_KEY") ?? env("POLYMARKET_RELAYER_KEY"),
  relayerAddress: env("POLYMARKET_RELAYER_ADDRESS"),
  builderCode: env("POLYMARKET_BUILDER_CODE"),
  tradingEnabled: env("TRADING_ENABLED") === "1",
  maxOrderUsd: Number(env("MAX_ORDER_USD") ?? 500),
  secretsDir: resolve(ROOT, ".secrets"),
  webDist: resolve(ROOT, "web/dist"),
};

export function redact(v: string | undefined): string {
  if (!v) return "(vazio)";
  return v.length <= 10 ? "***" : `${v.slice(0, 6)}…${v.slice(-4)}`;
}
