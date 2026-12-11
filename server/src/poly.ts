// Cliente Polymarket único e sempre aquecido.
// - Reaproveita credenciais CLOB em cache (evita assinatura L1 a cada boot).
// - fetch instrumentado: mede cada chamada HTTP para sabermos onde está o atraso.
// - Loop de keep-alive mantém a conexão TLS com o CLOB aberta (sem handshake na hora da ordem).
import { createPublicClient, createSecureClient, relayerApiKey } from "@polymarket/client";
import { privateKey } from "@polymarket/client/viem";
import { privateKeyToAccount } from "viem/accounts";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { resolve } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { hashTypedData } from "viem";
import { config, redact } from "./config";
import { log } from "./log";

export type Timing = { method: string; host: string; path: string; status: number; ms: number };

// Contexto por operação (ex.: uma ordem), propagado por AsyncLocalStorage (seguro com ordens simultâneas):
// - mede cada chamada HTTP da operação;
// - permite abortar as chamadas da fase atual (tempo esgotado) e barrar qualquer chamada depois disso;
// - registra se o POST da ordem já saiu (para saber se um tempo esgotado é "não enviada" ou "incerta").
export type OpCtx = {
  timings: Timing[];
  signal?: AbortSignal;
  posted?: boolean; // o POST /order(s) já foi disparado
  orderHash?: string; // hash EIP-712 da ordem assinada (= orderID na CLOB)
};
const als = new AsyncLocalStorage<OpCtx>();
export const opCtx = () => als.getStore();
export function runOp<T>(ctx: OpCtx, fn: () => Promise<T>): Promise<T> {
  return als.run(ctx, fn);
}
export async function withTimings<T>(fn: () => Promise<T>): Promise<{ result: T; timings: Timing[] }> {
  const outer = als.getStore();
  if (outer) return { result: await fn(), timings: outer.timings };
  const ctx: OpCtx = { timings: [] };
  const result = await als.run(ctx, fn);
  return { result, timings: ctx.timings };
}

const timedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const t0 = performance.now();
  const req = input instanceof Request ? input : null;
  const url = new URL(req ? req.url : String(input));
  const method = init?.method ?? req?.method ?? "GET";
  const ctx = als.getStore();
  if (ctx?.signal?.aborted) throw new DeskError("ABORTED", "Operação cancelada (tempo esgotado)");
  let signal = init?.signal ?? req?.signal ?? undefined;
  if (ctx?.signal) signal = signal ? AbortSignal.any([signal, ctx.signal]) : ctx.signal;
  if (ctx && method === "POST" && /^\/orders?$/.test(url.pathname)) ctx.posted = true;
  const res = await fetch(input, { ...init, signal, keepalive: true });
  const t: Timing = { method, host: url.host, path: url.pathname, status: res.status, ms: +(performance.now() - t0).toFixed(1) };
  ctx?.timings.push(t);
  // Ordens vão ao clob (POST); a data-api só alimenta painéis em segundo plano (posições, holders, entradas).
  const bg = url.host.startsWith("data-api.") || (method === "GET" && url.pathname.startsWith("/data/"));
  if (t.ms > (bg ? 1_500 : 800)) log.warn(`HTTP lento ${method} ${url.host}${url.pathname} ${t.ms}ms${bg ? " (segundo plano, não afeta ordens)" : ""}`);
  return res;
};

export const publicClient = createPublicClient({ fetch: timedFetch });

type Secure = Awaited<ReturnType<typeof createSecureClient>>;
let secure: Secure | null = null;
let secureError: string | null = null;

const credsPath = resolve(config.secretsDir, "clob-creds.json");

function loadCachedCreds(): any | undefined {
  try {
    if (existsSync(credsPath)) return JSON.parse(readFileSync(credsPath, "utf8"));
  } catch {}
  return undefined;
}

function saveCreds(creds: unknown) {
  mkdirSync(config.secretsDir, { recursive: true });
  writeFileSync(credsPath, JSON.stringify(creds), { mode: 0o600 });
  try { chmodSync(credsPath, 0o600); } catch {}
}

export async function initSecure(): Promise<void> {
  if (!config.privateKey) {
    secureError = "POLYMARKET_EMAIL_PRIVATE_KEY ausente no .dev.vars";
    log.warn(secureError);
    return;
  }
  const signerAddress = privateKeyToAccount(config.privateKey).address;
  const apiKey = config.relayerKey
    ? relayerApiKey({ key: config.relayerKey, address: config.relayerAddress ?? signerAddress })
    : undefined;

  const base = {
    signer: captureOrderHash(privateKey(config.privateKey)),
    wallet: config.wallet,
    fetch: timedFetch,
    apiKey,
    onRateLimitUpdate: (u: unknown) => log.debug("rate-limit", u),
  };

  const cached = loadCachedCreds();
  const t0 = performance.now();
  try {
    secure = await createSecureClient(cached ? { ...base, credentials: cached } : base);
  } catch (e) {
    if (cached) {
      log.warn("Credenciais em cache recusadas, derivando novas…");
      secure = await createSecureClient(base).catch((err) => {
        secureError = describeError(err);
        return null;
      });
    } else {
      secureError = describeError(e);
    }
  }
  if (!secure) {
    log.error(`Falha ao autenticar na Polymarket: ${secureError}`);
    return;
  }
  saveCreds(secure.credentials);
  const acc = secure.account;
  log.info(
    `Autenticado em ${(performance.now() - t0).toFixed(0)}ms · signer ${redact(acc.signer)} · carteira ${acc.wallet} · tipo ${acc.walletType}`,
  );
  if (config.wallet && acc.wallet.toLowerCase() !== config.wallet.toLowerCase()) {
    log.warn(`Atenção: carteira ativa (${acc.wallet}) difere de POLYMARKET_WALLET_ADDRESS (${config.wallet})`);
  }
}

/**
 * Envolve o signer para calcular o hash EIP-712 de cada ordem no momento da assinatura.
 * Esse hash é o orderID da CLOB: com ele dá para perguntar à corretora se uma ordem cuja resposta
 * se perdeu (rede caiu, tempo esgotado) chegou ou não, sem risco de enviar outra igual.
 * Carteiras POLY_1271 assinam um "TypedDataSign" que embrulha a ordem em `contents`.
 */
function captureOrderHash<S extends { signTypedData: (r: any) => Promise<any> }>(signer: S): S {
  const orig = signer.signTypedData.bind(signer);
  signer.signTypedData = async (r: any) => {
    const ctx = als.getStore();
    if (ctx) {
      try {
        const order = r?.primaryType === "Order" ? r.message : r?.primaryType === "TypedDataSign" ? r.message?.contents : null;
        if (order && r.types?.Order)
          ctx.orderHash = hashTypedData({ domain: r.domain, types: { Order: r.types.Order }, primaryType: "Order", message: order });
      } catch (e) {
        log.debug(`hash da ordem indisponível: ${String(e)}`);
      }
    }
    return orig(r);
  };
  return signer;
}

export function getSecure(): Secure {
  if (!secure) throw new DeskError("NOT_AUTHENTICATED", secureError ?? "Cliente ainda não autenticado");
  return secure;
}

export function secureStatus() {
  return {
    authenticated: !!secure,
    error: secureError,
    wallet: secure?.account.wallet ?? config.wallet ?? null,
    tradingEnabled: config.tradingEnabled,
    maxOrderUsd: config.maxOrderUsd,
  };
}

// Mantém a conexão TLS com o CLOB quente. Bun reaproveita conexões por host.
export function startKeepWarm() {
  const hosts = ["https://clob.polymarket.com/time", "https://data-api.polymarket.com/", "https://gamma-api.polymarket.com/sports"];
  let last = 0;
  const tick = async () => {
    const t0 = performance.now();
    await fetch(hosts[0], { keepalive: true }).then((r) => r.arrayBuffer()).catch(() => {});
    last = performance.now() - t0;
    clobRtt = last;
  };
  tick();
  setInterval(tick, 10_000);
  setInterval(() => {
    for (const h of hosts.slice(1)) fetch(h, { keepalive: true }).then((r) => r.arrayBuffer()).catch(() => {});
  }, 25_000);
}
export let clobRtt = 0;

export class DeskError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

export function describeError(e: unknown): string {
  if (e instanceof DeskError) return e.message;
  if (e && typeof e === "object") {
    const any = e as any;
    const parts = [any.name, any.code, any.message].filter(Boolean);
    if (parts.length) return parts.join(": ");
  }
  return String(e);
}
