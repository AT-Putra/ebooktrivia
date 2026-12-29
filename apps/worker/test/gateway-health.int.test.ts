// The minute-by-minute check of the payment gateways: when one is marked down and back, what the Owner is told, and what the check sends.
import type { HttpFetch } from "@ebooktrivia/adapters";
import { SECRET_NAMES } from "@ebooktrivia/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type GatewayProbeDeps, probeGateways } from "../src/gateway-health.ts";
import { sql } from "./support/db.ts";
import { createOrder, createShop, silentLog, workerPool } from "./support/midtrans.ts";

const workerSql = workerPool(2);
const KEYS = { midtrans: SECRET_NAMES.midtransServerKey("sandbox"), duitku: SECRET_NAMES.duitkuCredentials("sandbox") } as const;
const configure = async (...gateways: (keyof typeof KEYS)[]): Promise<void> => {
  for (const g of gateways) {
    await sql`INSERT INTO settings_secrets (scope, name, ciphertext, nonce, sealed_dek, key_id, last4) VALUES ('payment', ${KEYS[g]}, ${Buffer.alloc(32, 1)}, ${Buffer.alloc(12, 1)}, ${Buffer.alloc(80, 1)}, 'test', 'last') ON CONFLICT DO NOTHING`;
  }
};
const clean = async (): Promise<void> => {
  await sql`DELETE FROM gateway_health`;
  await sql`DELETE FROM settings_secrets WHERE name = ANY (${Object.values(KEYS)})`;
  await sql`DELETE FROM alerts WHERE kind LIKE 'payment_gateway_%'`;
};
beforeEach(clean);
afterEach(clean);

interface Net {
  readonly deps: GatewayProbeDeps;
  readonly calls: { url: string; method: string; headers: Record<string, string> }[];
  down: "midtrans" | "duitku" | null;
}
function net(mode: GatewayProbeDeps["mode"] = "production"): Net {
  const calls: Net["calls"] = [];
  const fetch: HttpFetch = (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers });
    if (state.down !== null && url.includes(state.down)) return Promise.reject(new TypeError("fetch failed"));
    return Promise.resolve(new Response("", { status: 405 }));
  };
  const state: Net = { deps: { sql: workerSql, fetch, mode, log: silentLog }, calls, down: null };
  return state;
}
const rounds = async (n: Net, count: number): Promise<string[]> => {
  const changed: string[] = [];
  for (let i = 0; i < count; i++) changed.push(...(await probeGateways(n.deps)));
  return changed;
};
const health = async (): Promise<Record<string, string>> => Object.fromEntries((await sql<{ gateway: string; status: string }[]>`SELECT gateway, status FROM gateway_health`).map((r) => [r.gateway, r.status]));
const told = () => sql<{ kind: string; severity: string; message: string }[]>`SELECT kind, severity, message FROM alerts WHERE kind LIKE 'payment_gateway_%' ORDER BY created_at`;

describe("probeGateways", () => {
  it("marks a gateway down after three failed checks and back after five good ones, and tells the Owner once each time", async () => {
    await configure("midtrans", "duitku");
    const n = net();
    expect(await rounds(n, 1)).toEqual([]);
    n.down = "duitku";
    expect(await rounds(n, 2)).toEqual([]);
    expect(await rounds(n, 1)).toEqual(["duitku"]);
    expect(await health()).toEqual({ midtrans: "up", duitku: "down" });
    expect(await rounds(n, 3)).toEqual([]);
    n.down = null;
    expect(await rounds(n, 4)).toEqual([]);
    expect(await rounds(n, 1)).toEqual(["duitku"]);
    expect(await health()).toEqual({ midtrans: "up", duitku: "up" });
    const alerts = await told();
    expect(alerts.map((a) => [a.kind, a.severity])).toEqual([
      ["payment_gateway_down", "critical"],
      ["payment_gateway_up", "warning"],
    ]);
    expect(alerts[0]?.message).toMatch(/^Duitku is not taking payments\. New orders go to the other/);
  });

  it("checks only gateways with a key for this environment, with a plain request that carries no key", async () => {
    await configure("midtrans");
    const n = net();
    n.down = "midtrans";
    await rounds(n, 3);
    expect(await health()).toEqual({ midtrans: "down" });
    expect((await told())[0]?.message).toMatch(/No other payment gateway is set up: new orders FAIL/);
    expect(new Set(n.calls.map((c) => `${c.method} ${c.url} ${Object.keys(c.headers).join()}`))).toEqual(new Set(["GET https://app.sandbox.midtrans.com/snap/v1/transactions accept"]));
    // The key is gone: so is what was known about the gateway.
    await sql`DELETE FROM settings_secrets WHERE name = ${KEYS.midtrans}`;
    await rounds(n, 1);
    expect(await health()).toEqual({});
  });

  it("asks the sandbox in development mode, whatever the settings say", async () => {
    await configure("duitku");
    await sql`UPDATE app_settings SET value = '"production"' WHERE key = 'midtrans.environment'`;
    try {
      const n = net("development");
      await rounds(n, 1);
      expect(n.calls.map((c) => c.url)).toEqual(["https://api-sandbox.duitku.com/api/merchant/createInvoice"]);
    } finally {
      await sql`UPDATE app_settings SET value = '"sandbox"' WHERE key = 'midtrans.environment'`;
    }
  });

  it("sees a gateway that answers but cannot create payments; refusals of a buyer's data do not count", async () => {
    await configure("midtrans", "duitku");
    const shop = await createShop();
    const n = net();
    const failed = async (error: string): Promise<void> => {
      const order = await createOrder(shop);
      await sql`UPDATE midtrans_attempts SET gateway = 'duitku', status = 'requested', error = ${error} WHERE order_id = ${order.id}`;
    };
    for (let i = 0; i < 3; i++) await failed("duitku:rejected");
    expect(await rounds(n, 3)).toEqual([]);
    for (let i = 0; i < 3; i++) await failed("duitku:unavailable");
    expect(await rounds(n, 3)).toEqual(["duitku"]);
    await sql`UPDATE midtrans_attempts SET gateway = 'midtrans' WHERE gateway = 'duitku'`;
  });
});
