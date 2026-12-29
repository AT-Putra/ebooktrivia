// The shared-password gate of the development copy (EBT_APP_MODE=development; core dev-access.ts). It does not exist in production:
// the runtime has no devGate there and the routes answer 404.
//
//   GET  /api/v1/dev/gate/check   asked by Caddy (forward_auth, infra/caddy/dev.Caddyfile) before every page of the development
//                                 landing, play and order hosts: 204 with a valid pass, else a redirect to the password page.
//   GET  /api/v1/dev/gate         the password page. A magic link keeps its secret in the URL fragment, which never reaches a server;
//                                 the page puts the fragment back on the form's address so the redirect after the password keeps it.
//   POST /api/v1/dev/gate         checks the password (rate-limited, fail closed) and sets the pass on the development domain.
//
// Not behind the password, because the callers are not people with a browser: the payment and WAHA webhooks and the signed files (each
// carries a signature) and the landing-page API (it needs that page's secret lp_key, which only the gated page contains).
import { randomBytes } from "node:crypto";
import { DEV_ACCESS_COOKIE, DEV_ACCESS_SETTING, DEV_ACCESS_TTL_MS, type DevAccessRecord, devPasswordMatches, devPassValid, devReturnUrl, issueDevPass, parseDevAccess } from "@ebooktrivia/core";
import { clientIp, throttleBucket } from "@ebooktrivia/edge";
import type { Sql } from "./db.ts";
import { readRawBody } from "./http.ts";
import type { Logger } from "./log.ts";
import { type MessageKey, t } from "./t.ts";
import { hitRateLimits, type Valkey } from "./valkey.ts";

export interface DevGateDeps {
  readonly sql: Sql;
  readonly valkey: Valkey;
  readonly domain: string;
  readonly key: Buffer;
  readonly log: Logger;
}

export const GATE_PATH = "/api/v1/dev/gate";
/** Wrong or right, each try costs one scrypt. Per address enough for a room of testers behind one connection, and a ceiling over all of them. */
export const GATE_LIMITS = { perIp: 30, global: 300, windowMs: 10 * 60_000 } as const;

async function storedPassword(sql: Sql): Promise<DevAccessRecord | null> {
  const [row] = await sql<{ value: unknown }[]>`SELECT value FROM public.app_settings WHERE key = ${DEV_ACCESS_SETTING}`;
  return parseDevAccess(row?.value);
}

function cookieOf(headers: Headers): string | undefined {
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const [name, ...rest] = part.trim().split("=");
    if (name === DEV_ACCESS_COOKIE) return rest.join("=");
  }
  return undefined;
}

const NO_STORE = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow" } as const;
const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`);

function page(deps: DevGateDeps, status: number, to: string, error: MessageKey | null, extra: Record<string, string> = {}): Response {
  const nonce = randomBytes(16).toString("base64");
  const alert = error === null ? "" : `<p role="alert" id="e">${escapeHtml(t(error))}</p>`;
  const html = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(t("devGate.pageTitle"))}</title>
<style nonce="${nonce}">body{margin:0;min-height:100dvh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif;background:#f8fafc;color:#0f172a}main{box-sizing:border-box;width:min(24rem,100%);padding:1.5rem}h1{font-size:1.25rem;margin:0 0 .5rem}label{display:block;margin:1rem 0 .25rem;font-weight:600}input,button{box-sizing:border-box;width:100%;min-height:2.75rem;font:inherit;border-radius:.5rem}input{border:2px solid #64748b;padding:0 .75rem;background:#fff;color:inherit}button{margin-top:1rem;border:0;background:#1e40af;color:#fff;font-weight:600;cursor:pointer}:focus-visible{outline:3px solid #1e40af;outline-offset:2px}#e{color:#b91c1c;font-weight:600}</style></head>
<body><main><h1>${escapeHtml(t("devGate.pageTitle"))}</h1><p>${escapeHtml(t("devGate.intro"))}</p>${alert}
<form method="post" action="${GATE_PATH}"><input type="hidden" name="to" value="${escapeHtml(to)}"><label for="p">${escapeHtml(t("devGate.password"))}</label><input id="p" name="password" type="password" autocomplete="current-password" required autofocus${error === null ? "" : ' aria-invalid="true" aria-describedby="e"'}><button>${escapeHtml(t("devGate.submit"))}</button></form></main>
<script nonce="${nonce}">document.forms[0].action="${GATE_PATH}"+location.hash</script></body></html>`;
  return new Response(html, {
    status,
    headers: {
      ...NO_STORE,
      "content-type": "text/html; charset=utf-8",
      // A browser also applies form-action to the redirect after the form: the page that asked may be on any development host.
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'self' https://*.${deps.domain}; base-uri 'none'; frame-ancestors 'none'`,
      ...extra,
    },
  });
}

/** Caddy's question. Anything but a clear yes is a redirect to the password page (a database failure included). */
export async function gateCheck(deps: DevGateDeps, request: Request, now: Date = new Date()): Promise<Response> {
  try {
    const record = await storedPassword(deps.sql);
    if (record !== null && devPassValid(cookieOf(request.headers), record, deps.key, now)) return new Response(null, { status: 204, headers: NO_STORE });
  } catch (error) {
    deps.log("error", "dev_gate.failed", { reason: "database" }, error);
  }
  const host = request.headers.get("x-forwarded-host") ?? "";
  const uri = request.headers.get("x-forwarded-uri") ?? "/";
  const to = devReturnUrl(`https://${host}${uri}`, deps.domain);
  return new Response(null, { status: 302, headers: { ...NO_STORE, location: `https://play.${deps.domain}${GATE_PATH}?to=${encodeURIComponent(to)}` } });
}

export function gatePage(deps: DevGateDeps, request: Request): Response {
  return page(deps, 200, devReturnUrl(new URL(request.url).searchParams.get("to"), deps.domain), null);
}

export async function gateSubmit(deps: DevGateDeps, request: Request, now: Date = new Date()): Promise<Response> {
  let to = devReturnUrl(null, deps.domain);
  try {
    const bytes = await readRawBody(request, 8 * 1024);
    const form = new URLSearchParams(bytes === undefined ? "" : Buffer.from(bytes).toString("utf8"));
    to = devReturnUrl(form.get("to"), deps.domain);
    const limited = await hitRateLimits(deps.valkey, [
      { key: `dev:gate:ip:${throttleBucket(clientIp(request.headers))}`, limit: GATE_LIMITS.perIp, windowMs: GATE_LIMITS.windowMs },
      { key: "dev:gate:all", limit: GATE_LIMITS.global, windowMs: GATE_LIMITS.windowMs },
    ]);
    if (!limited.allowed) {
      deps.log("warn", "dev_gate.refused", { reason: "rate_limited" });
      return page(deps, 429, to, "devGate.rateLimited", { "retry-after": String(limited.retryAfterSeconds) });
    }
    const record = await storedPassword(deps.sql);
    if (record === null) {
      deps.log("warn", "dev_gate.refused", { reason: "no_password_set" });
      return page(deps, 503, to, "devGate.unavailable");
    }
    if (!devPasswordMatches(record, form.get("password") ?? "")) {
      deps.log("warn", "dev_gate.refused", { reason: "wrong_password" });
      return page(deps, 401, to, "devGate.wrong");
    }
    const cookie = `${DEV_ACCESS_COOKIE}=${issueDevPass(record, deps.key, now)}; Domain=${deps.domain}; Path=/; Max-Age=${String(DEV_ACCESS_TTL_MS / 1000)}; Secure; HttpOnly; SameSite=Lax`;
    return new Response(null, { status: 303, headers: { ...NO_STORE, location: to, "set-cookie": cookie } });
  } catch (error) {
    deps.log("error", "dev_gate.failed", { reason: "internal" }, error);
    return page(deps, 503, to, "devGate.unavailable");
  }
}
