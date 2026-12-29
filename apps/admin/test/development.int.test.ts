// The development copy's console page: the shared password and the reset request, as the admin_rw login; refused in production.
import { DEV_ACCESS_SETTING, DEV_RESET_SETTING, devPasswordMatches, parseDevAccess } from "@ebooktrivia/core";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AuthRuntime } from "../src/lib/auth/runtime.ts";
import { devPasswordSetAt, listTesters, requestTesterReset, saveDevPassword } from "../src/lib/settings/development.ts";
import { asAdmin, createTestAdmin, newRuntime, root, suffix } from "./support.ts";

let rt: AuthRuntime;
let ownerId: string;
beforeAll(async () => {
  rt = newRuntime();
  ownerId = (await createTestAdmin(rt, "owner")).userId;
});
afterEach(async () => {
  await root`DELETE FROM app_settings WHERE key IN (${DEV_ACCESS_SETTING}, ${DEV_RESET_SETTING})`;
});
const form = (fields: Record<string, string>): FormData => {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
};
const as = <T>(fn: () => Promise<T>): Promise<T> => asAdmin(ownerId, fn);
const stored = async (key: string) => (await root<{ value: unknown }[]>`SELECT value FROM app_settings WHERE key = ${key}`)[0]?.value;

async function testOrder(phone: string): Promise<void> {
  const [product] = await root<{ id: string }[]>`INSERT INTO products (title, price_idr) VALUES ('E', 49000) RETURNING id`;
  const [program] = await root<{ id: string }[]>`
    INSERT INTO programs (product_id, slug, name, status, sales_start_at, sales_end_at, grace_days) VALUES (${product?.id ?? ""}, ${`p-${suffix()}`}, 'P', 'published', now() - interval '1 day', now() + interval '9 days', 3) RETURNING id`;
  const [lp] = await root<{ id: string }[]>`INSERT INTO landing_pages (lp_key, name, program_id) VALUES (${`lp_${suffix()}${suffix()}`}, 'LP', ${program?.id ?? ""}) RETURNING id`;
  await root`
    INSERT INTO orders (public_id, order_code, landing_page_id, program_id, product_id, buyer_name, buyer_phone, buyer_email, buyer_key, amount_idr, expires_at)
    VALUES (${`${suffix()}${suffix()}${suffix()}`}, ${Array.from({ length: 10 }, () => "0123456789ABCDEFGHJKMNPQRSTVWXYZ".charAt(Math.floor(Math.random() * 32))).join("")}, ${lp?.id ?? ""}, ${program?.id ?? ""}, ${product?.id ?? ""},
            'Rina Tester', ${phone}, 'rina@example.test', ${Buffer.alloc(32, 7)}, 49000, now() + interval '1 hour')`;
}

describe("the shared password", () => {
  it("is stored hashed, matches what was typed, and is never in the audit log", async () => {
    expect(await devPasswordSetAt(rt.sql)).toBeNull();
    const password = `kata sandi ${suffix()}`;
    await as(() => saveDevPassword(rt.sql, "development", ownerId, form({ password })));
    const record = parseDevAccess(await stored(DEV_ACCESS_SETTING));
    expect(record !== null && devPasswordMatches(record, password)).toBe(true);
    expect(await devPasswordSetAt(rt.sql)).toBeInstanceOf(Date);
    const audit = JSON.stringify(await root`SELECT * FROM audit_log WHERE entity_id = ${DEV_ACCESS_SETTING}`);
    for (const secret of [password, record?.hash ?? "?", record?.version ?? "?"]) expect(audit).not.toContain(secret);
  });
  it("needs 10 characters, and does not exist in production", async () => {
    await expect(as(() => saveDevPassword(rt.sql, "development", ownerId, form({ password: "short" })))).rejects.toThrow(/10 to 128/);
    await expect(as(() => saveDevPassword(rt.sql, "production", ownerId, form({ password: "long enough password" })))).rejects.toThrow(/development mode only/);
    expect(await stored(DEV_ACCESS_SETTING)).toBeUndefined();
  });
});

describe("resetting a tester", () => {
  it("asks for the reset once per number, shows it as running, and never deletes anything itself", async () => {
    const phone = `+62812${String(Date.now()).slice(-8)}`;
    await testOrder(phone);
    for (let i = 0; i < 2; i++) await as(() => requestTesterReset(rt.sql, "development", ownerId, form({ phone })));
    expect(await stored(DEV_RESET_SETTING)).toEqual([phone]);
    expect((await listTesters(rt.sql)).find((t) => t.phone === phone)).toMatchObject({ name: "Rina Tester", orders: 1, paid: 0, setsPlayed: 0, resetting: true });
    expect(await root`SELECT 1 FROM orders WHERE buyer_phone = ${phone}`).toHaveLength(1);
  });
  it("is refused for a number without orders, and in production", async () => {
    await expect(as(() => requestTesterReset(rt.sql, "development", ownerId, form({ phone: "+6281100000000" })))).rejects.toThrow(/no data/);
    await expect(as(() => requestTesterReset(rt.sql, "production", ownerId, form({ phone: "+6281100000000" })))).rejects.toThrow(/development mode only/);
  });
});
