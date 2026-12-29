// Every minute: can new orders be paid at each payment gateway this deployment has a key for? (Owner decision 2026-12-29.) The answer is a
// row of public.gateway_health; the checkout sends new orders to the other gateway while one is down (apps/public lib/checkout), and the
// Owner is told when a gateway goes down and when it is back. The rule for "down" and "back" is core nextGatewayHealth.
//
// A check fails when the gateway's create address does not answer or answers 5xx (a plain GET without a key: nothing is created and nothing
// secret is sent), or when its last three payments of the past minutes could not be created. The second half sees what the first cannot: an
// address that answers while creating fails, and a refused key.
// shortcut: one bank or wallet failing INSIDE a gateway is not seen; that needs statistics of paid orders per method.
import { DUITKU_ENDPOINTS, type HttpFetch, MIDTRANS_ENDPOINTS } from "@ebooktrivia/adapters";
import { type AppMode, GATEWAY_HEALTHY, type GatewayEnvironment, gatewayEnvironment, type GatewayHealth, gatewayLabel, nextGatewayHealth, PAYMENT_GATEWAYS, type PaymentGateway } from "@ebooktrivia/core";
import { SECRET_NAMES } from "@ebooktrivia/db";
import type postgres from "postgres";
import type { Logger } from "./log.ts";
import { raiseAlertIn } from "./sweepers.ts";

export const GATEWAY_PROBE_INTERVAL_MS = 60_000;

const CREATE_ADDRESS: Readonly<Record<PaymentGateway, (environment: GatewayEnvironment) => string>> = {
  midtrans: (environment) => `${MIDTRANS_ENDPOINTS[environment].snapBaseUrl}/snap/v1/transactions`,
  duitku: (environment) => `${DUITKU_ENDPOINTS[environment].createBaseUrl}/api/merchant/createInvoice`,
};
const KEY_NAME: Readonly<Record<PaymentGateway, (environment: GatewayEnvironment) => string>> = {
  midtrans: SECRET_NAMES.midtransServerKey,
  duitku: SECRET_NAMES.duitkuCredentials,
};

export interface GatewayProbeDeps {
  readonly sql: postgres.Sql;
  readonly fetch: HttpFetch;
  readonly mode: AppMode;
  readonly log: Logger;
}

async function answers(fetch: HttpFetch, url: string): Promise<boolean> {
  try {
    return (await fetch(url, { method: "GET", headers: { accept: "application/json" } })).status < 500;
  } catch {
    return false;
  }
}

/** The last three payments tried at the gateway in five minutes all failed, none because of the buyer's own data (`rejected`). */
async function creatingFails(sql: postgres.Sql, gateway: PaymentGateway): Promise<boolean> {
  const [row] = await sql<{ failing: boolean }[]>`
    SELECT count(*) = 3 AND coalesce(bool_and(error IS NOT NULL AND error NOT LIKE '%:rejected'), false) AS failing
      FROM (SELECT a.error FROM public.midtrans_attempts a
             WHERE a.gateway = ${gateway} AND a.created_at > now() - interval '5 minutes' AND (a.status = 'created' OR a.error IS NOT NULL)
             ORDER BY a.created_at DESC LIMIT 3) last`;
  return row?.failing === true;
}

/** One round over the gateways with a key. Returns the gateways whose status changed. */
export async function probeGateways(deps: GatewayProbeDeps): Promise<PaymentGateway[]> {
  const { sql } = deps;
  const [setting] = await sql<{ value: unknown }[]>`SELECT value FROM public.app_settings WHERE key = 'midtrans.environment'`;
  const environment = gatewayEnvironment(setting?.value, deps.mode);
  if (environment === null) return [];
  const keys = new Set((await sql<{ name: string }[]>`SELECT name FROM public.settings_secrets WHERE scope = 'payment' AND adnet_id IS NULL`).map((r) => r.name));
  const configured = PAYMENT_GATEWAYS.map((g) => g.code).filter((g) => keys.has(KEY_NAME[g](environment)));
  await sql`DELETE FROM public.gateway_health WHERE gateway <> ALL (${configured})`;
  const changed = await Promise.all(
    configured.map(async (gateway) => {
      const reachable = await answers(deps.fetch, CREATE_ADDRESS[gateway](environment));
      return (await record(deps, gateway, reachable && !(await creatingFails(sql, gateway)), configured.length > 1)) ? gateway : undefined;
    }),
  );
  return changed.filter((g) => g !== undefined);
}

async function record(deps: GatewayProbeDeps, gateway: PaymentGateway, ok: boolean, hasOther: boolean): Promise<boolean> {
  const label = gatewayLabel(gateway);
  return deps.sql.begin(async (tx) => {
    const [row] = await tx<GatewayHealth[]>`SELECT status, streak FROM public.gateway_health WHERE gateway = ${gateway} FOR UPDATE`;
    const before = row ?? GATEWAY_HEALTHY;
    const after = nextGatewayHealth(before, ok);
    const changed = after.status !== before.status;
    const [saved] = await tx<{ changed_at: Date }[]>`
      INSERT INTO public.gateway_health AS h (gateway, status, streak, checked_at, changed_at) VALUES (${gateway}, ${after.status}, ${after.streak}, now(), now())
      ON CONFLICT (gateway) DO UPDATE SET status = excluded.status, streak = excluded.streak, checked_at = now(), changed_at = CASE WHEN ${changed} THEN now() ELSE h.changed_at END
      RETURNING changed_at`;
    if (!changed || saved === undefined) return false;
    const down = after.status === "down";
    await raiseAlertIn(tx, {
      kind: down ? "payment_gateway_down" : "payment_gateway_up",
      // The notice is a warning, not information: the Owner asked to be told, and recipients start at warnings.
      severity: down ? "critical" : "warning",
      dedupeKey: `payment_gateway_${after.status}:${gateway}:${String(saved.changed_at.getTime())}`,
      message: down
        ? `${label} is not taking payments. ${hasOther ? "New orders go to the other payment gateway until it is back" : "No other payment gateway is set up: new orders FAIL until it is back"}`
        : `${label} takes payments again: landing pages use their own gateway as before`,
      payload: { gateway, status: after.status },
    });
    deps.log.warn({ gateway, status: after.status }, "payment gateway status changed");
    return true;
  });
}
