// Every minute: can new orders be paid at each payment gateway this deployment has a key for? (Owner decision 2026-12-29.) The answer is a
// row of public.gateway_health; the checkout sends new orders to the other gateway while one is down (apps/public lib/checkout), and the
// Owner is told when a gateway goes down and when it is back. The rule for "down" and "back" is core nextGatewayHealth.
//
// A check fails when
//   - the gateway's key cannot be opened;
//   - its create address does not answer or answers 5xx (a plain GET without a key: nothing is created and nothing secret is sent; the real
//     addresses answer 404 and 405, looked at on 2026-12-29);
//   - its last three payments could not be created. That sees what the address does not tell, a refused key for one. A gateway that is down
//     for this is back only after a payment WAS created there: silence is no proof, because a down gateway gets no orders. The checkout
//     sends it one every ten minutes to find out (apps/public lib/checkout/gateways.ts).
// shortcut: one bank or wallet failing INSIDE a gateway is not seen; that needs statistics of paid orders per method.
import { DUITKU_ENDPOINTS, type HttpFetch, isSafeFetchError, MIDTRANS_ENDPOINTS } from "@ebooktrivia/adapters";
import {
  type AppMode,
  enabledMidtransMethods,
  GATEWAY_HEALTHY,
  type GatewayEnvironment,
  gatewayEnvironment,
  type GatewayHealth,
  gatewayLabel,
  nextGatewayHealth,
  PAYMENT_GATEWAYS,
  type PaymentGateway,
} from "@ebooktrivia/core";
import { SECRET_NAMES } from "@ebooktrivia/db";
import type postgres from "postgres";
import type { Logger } from "./log.ts";
import { MidtransKeyUnavailable } from "./midtrans-access.ts";
import type { GatewayAccess } from "./payments.ts";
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

export interface GatewayProbeDeps extends GatewayAccess {
  readonly sql: postgres.Sql;
  readonly fetch: HttpFetch;
  readonly mode: AppMode;
  readonly log: Logger;
  /** A gateway checked less than this ago is left alone: two workers (a deploy) must not count twice as fast. */
  readonly minAgeMs?: number;
}

async function answers(fetch: HttpFetch, url: string): Promise<boolean> {
  try {
    return (await fetch(url, { method: "GET", headers: { accept: "application/json" } })).status < 500;
  } catch (error) {
    // safe-fetch refuses to follow a redirect, but one was an answer.
    return isSafeFetchError(error) && error.httpStatus !== undefined && error.httpStatus < 500;
  }
}

async function keyOpens(deps: GatewayProbeDeps, gateway: PaymentGateway): Promise<boolean> {
  try {
    await (gateway === "midtrans" ? deps.midtrans(deps.sql) : deps.duitku?.(deps.sql));
    return true;
  } catch (error) {
    if (error instanceof MidtransKeyUnavailable) return false;
    throw error;
  }
}

interface HealthRow extends GatewayHealth {
  readonly gateway: PaymentGateway;
  readonly environment: string;
  readonly changed_at: Date;
}

/**
 * The gateway's last three payments all failed, none because of the buyer's own data (`rejected`). While it is up, those of the last five
 * minutes count, and none from before its last change; while it is down, those since the trouble began, until one was created.
 */
async function creatingFails(tx: postgres.TransactionSql, gateway: PaymentGateway, before: HealthRow | undefined): Promise<boolean> {
  const since =
    before?.status === "down"
      ? tx`${before.changed_at}::timestamptz - interval '5 minutes'`
      : tx`greatest(now() - interval '5 minutes', ${before?.changed_at ?? new Date(0)}::timestamptz)`;
  const [row] = await tx<{ failing: boolean }[]>`
    SELECT count(*) = 3 AND coalesce(bool_and(error IS NOT NULL AND error NOT LIKE '%:rejected'), false) AS failing
      FROM (SELECT a.error FROM public.midtrans_attempts a
             WHERE a.gateway = ${gateway} AND a.created_at > ${since} AND (a.status = 'created' OR a.error IS NOT NULL)
             ORDER BY a.created_at DESC LIMIT 3) last`;
  return row?.failing === true;
}

/** One round over the gateways that are set up. Returns the gateways whose status changed. */
export async function probeGateways(deps: GatewayProbeDeps): Promise<PaymentGateway[]> {
  const { sql } = deps;
  const settings = new Map((await sql<{ key: string; value: unknown }[]>`SELECT key, value FROM public.app_settings WHERE key IN ('midtrans.environment', 'midtrans.enabled_methods')`).map((r) => [r.key, r.value]));
  const environment = gatewayEnvironment(settings.get("midtrans.environment"), deps.mode);
  if (environment === null) return [];
  const keys = new Set((await sql<{ name: string }[]>`SELECT name FROM public.settings_secrets WHERE scope = 'payment' AND adnet_id IS NULL`).map((r) => r.name));
  // Midtrans without a method takes no orders by the Owner's choice; the sweeper tells that (checkout_no_payment_methods).
  const used = PAYMENT_GATEWAYS.map((g) => g.code).filter(
    (g) => keys.has(KEY_NAME[g](environment)) && (g !== "midtrans" || enabledMidtransMethods(settings.get("midtrans.enabled_methods")).length > 0),
  );
  const probes = await Promise.all(
    used.map(async (gateway) => ({ gateway, reachable: await answers(deps.fetch, CREATE_ADDRESS[gateway](environment)), opens: await keyOpens(deps, gateway) })),
  );
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended('gateway_health', 0))`;
    await tx`DELETE FROM public.gateway_health WHERE gateway <> ALL (${used}) OR environment <> ${environment}`;
    const rows = await tx<(HealthRow & { fresh: boolean })[]>`
      SELECT gateway, environment, status, streak, changed_at, checked_at > clock_timestamp() - ${deps.minAgeMs ?? 50_000} * interval '1 millisecond' AS fresh FROM public.gateway_health`;
    const status = new Map<PaymentGateway, GatewayHealth["status"]>(rows.map((r) => [r.gateway, r.status]));
    const changed: { gateway: PaymentGateway; changedAt: Date }[] = [];
    for (const { gateway, reachable, opens } of probes) {
      const before = rows.find((r) => r.gateway === gateway);
      if (before?.fresh === true) continue;
      const after = nextGatewayHealth(before ?? GATEWAY_HEALTHY, reachable && opens && !(await creatingFails(tx, gateway, before)));
      const turned = after.status !== (before ?? GATEWAY_HEALTHY).status;
      const [saved] = await tx<{ changed_at: Date }[]>`
        INSERT INTO public.gateway_health AS h (gateway, environment, status, reachable, streak, checked_at, changed_at)
        VALUES (${gateway}, ${environment}, ${after.status}, ${reachable && opens}, ${after.streak}, clock_timestamp(), clock_timestamp())
        ON CONFLICT (gateway) DO UPDATE SET status = excluded.status, reachable = excluded.reachable, streak = excluded.streak, checked_at = excluded.checked_at,
               changed_at = CASE WHEN ${turned} THEN excluded.changed_at ELSE h.changed_at END
        RETURNING changed_at`;
      status.set(gateway, after.status);
      if (turned && saved !== undefined) changed.push({ gateway, changedAt: saved.changed_at });
    }
    // Told only now, when the state of BOTH gateways is known.
    for (const { gateway, changedAt } of changed) {
      const down = status.get(gateway) === "down";
      const label = gatewayLabel(gateway);
      const other = used.find((g) => g !== gateway && status.get(g) === "up");
      await raiseAlertIn(tx, {
        kind: down ? "payment_gateway_down" : "payment_gateway_up",
        // The notice is a warning, not information: the Owner asked to be told, and recipients start at warnings.
        severity: down ? "critical" : "warning",
        dedupeKey: `payment_gateway_${down ? "down" : "up"}:${gateway}:${String(changedAt.getTime())}`,
        message: down
          ? `${label} is not taking payments. ${other === undefined ? "No other payment gateway takes them either: new orders FAIL until one is back" : `New orders go to ${gatewayLabel(other)} until it is back`}`
          : `${label} takes payments again`,
        payload: { gateway, status: down ? "down" : "up", other: other ?? null },
      });
      deps.log.warn({ gateway, status: down ? "down" : "up" }, "payment gateway status changed");
    }
    return changed.map((c) => c.gateway);
  });
}
