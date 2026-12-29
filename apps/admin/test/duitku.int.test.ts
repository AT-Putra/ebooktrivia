// Duitku in the console: its sealed code and key, and the gateway a landing page uses, as the admin_rw login.
import { parseDuitkuCredentials } from "@ebooktrivia/adapters";
import { createSecretOpener, createSecretSealer, generateScopeKeyPair } from "@ebooktrivia/crypto";
import { SECRET_NAMES } from "@ebooktrivia/db";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { AuthRuntime } from "../src/lib/auth/runtime.ts";
import { clearDuitkuCredentials, duitkuPages, duitkuStatus, setDuitkuCredentials } from "../src/lib/settings/duitku.ts";
import type { SettingsConfig } from "../src/lib/settings/env.ts";
import { loadSettingsConfig } from "../src/lib/settings/env.ts";
import { createLandingPage, updateLandingPageSettings } from "../src/lib/settings/landing-pages.ts";
import { setEnvironment, setServerKey } from "../src/lib/settings/midtrans.ts";
import { asAdmin, createTestAdmin, newRuntime, root, suffix } from "./support.ts";

const keys = generateScopeKeyPair();
const settings: SettingsConfig = { ...loadSettingsConfig({}), sealer: createSecretSealer({ payment: keys.publicKey }) };
const development: SettingsConfig = { ...settings, mode: "development" };
const KEY = "0123456789abcdef0123456789abWXYZ";
let rt: AuthRuntime;
let ownerId: string;
let programId: string;
beforeAll(async () => {
  rt = newRuntime();
  ownerId = (await createTestAdmin(rt, "owner")).userId;
  const [product] = await root<{ id: string }[]>`INSERT INTO products (title, price_idr) VALUES ('E', 49000) RETURNING id`;
  const [program] = await root<{ id: string }[]>`
    INSERT INTO programs (product_id, slug, name, sales_start_at, sales_end_at, grace_days) VALUES (${product?.id ?? ""}, ${`dk-${suffix()}`}, 'P', now(), now() + interval '9 days', 30) RETURNING id`;
  programId = program?.id ?? "";
});
const as = <T>(fn: () => Promise<T>): Promise<T> => asAdmin(ownerId, fn);
const names = ["sandbox", "production"].map((e) => SECRET_NAMES.duitkuCredentials(e as "sandbox"));
afterEach(async () => {
  await root`UPDATE landing_pages SET gateway = 'midtrans' WHERE program_id = ${programId}`;
  await root`DELETE FROM settings_secrets WHERE name = ANY (${[...names, SECRET_NAMES.midtransServerKey("production")]})`;
  await root`UPDATE app_settings SET value = '"sandbox"' WHERE key = 'midtrans.environment'`;
});
const save = (environment: "sandbox" | "production", s = settings): Promise<void> => as(() => setDuitkuCredentials(rt.sql, s, environment, { merchantCode: " DS12345 ", apiKey: KEY }));
const page = (name: string): Promise<string> => as(() => createLandingPage(rt.sql, { name, programId }));
const use = (id: string, gateway: "midtrans" | "duitku", mode: "production" | "development" = "production"): Promise<void> =>
  as(() => updateLandingPageSettings(rt.sql, mode, id, { programId, gateway, active: true, adnetIds: [] }));

describe("the merchant code and API key", () => {
  it("are sealed together to the payment key, shown as set with the key's last 4, and never written to the audit log", async () => {
    await save("sandbox");
    expect(await duitkuStatus(rt.sql, "sandbox")).toMatchObject({ set: true, last4: "WXYZ" });
    expect((await duitkuStatus(rt.sql, "production")).set).toBe(false);
    const [row] = await root<Parameters<ReturnType<typeof createSecretOpener>["openSecret"]>[0][]>`
      SELECT id, scope, name, adnet_id AS "adnetId", bound_host AS "boundHost", key_id AS "keyId", ciphertext, nonce, sealed_dek AS "sealedDek" FROM settings_secrets WHERE name = ${names[0] ?? ""}`;
    if (row === undefined) throw new Error("not saved");
    expect(parseDuitkuCredentials(createSecretOpener({ payment: keys.privateKey }).openSecret(row))).toEqual({ merchantCode: "DS12345", apiKey: KEY });
    const audit = JSON.stringify(await root`SELECT * FROM audit_log WHERE entity_id = ${row.id}`);
    expect(audit).toContain("settings_secret.set");
    expect(audit).not.toContain(KEY);
  });

  it("refuses a code or key of another shape, a missing sealing key, and the production pair in development mode", async () => {
    const attempt = (merchantCode: string, apiKey: string, s = settings) => as(() => setDuitkuCredentials(rt.sql, s, "sandbox", { merchantCode, apiKey }));
    await expect(attempt("DS:1", KEY)).rejects.toThrow(/merchant code/);
    await expect(attempt("DS12345", "short")).rejects.toThrow(/API key/);
    await expect(attempt("DS12345", KEY, { ...settings, sealer: null })).rejects.toThrow(/sealing key/);
    await expect(save("production", development)).rejects.toThrow(/always uses the sandbox/);
    expect((await duitkuStatus(rt.sql, "sandbox")).set).toBe(false);
  });
});

describe("the gateway of a landing page", () => {
  it("can be Duitku only once this environment has its key; the change is audited", async () => {
    const id = await page("Halaman Duitku");
    await expect(use(id, "duitku")).rejects.toThrow(/Save Duitku's sandbox merchant code/);
    await save("sandbox");
    await use(id, "duitku");
    expect(await duitkuPages(rt.sql)).toContain("Halaman Duitku");
    const [audit] = await root<{ changes: Record<string, unknown> }[]>`SELECT changes FROM audit_log WHERE entity_id = ${id} AND action = 'landing_page.update' ORDER BY id DESC LIMIT 1`;
    expect(audit?.changes["gateway"]).toEqual({ before: "midtrans", after: "duitku" });
  });

  it("keeps the key while a page uses it, and the environment while that page would take no orders there", async () => {
    const id = await page("Halaman Terpakai");
    await save("sandbox");
    await use(id, "duitku");
    await expect(as(() => clearDuitkuCredentials(rt.sql, settings, "sandbox"))).rejects.toThrow(/Halaman Terpakai/);
    await as(() => setServerKey(rt.sql, settings, "production", `Mid-server-${suffix()}${suffix()}${suffix()}`));
    await expect(as(() => setEnvironment(rt.sql, "production", ownerId, "production"))).rejects.toThrow(/Duitku's production key first.*Halaman Terpakai/);
    await save("production");
    await as(() => setEnvironment(rt.sql, "production", ownerId, "production"));
    await use(id, "midtrans");
    await as(() => clearDuitkuCredentials(rt.sql, settings, "production"));
    expect((await duitkuStatus(rt.sql, "production")).set).toBe(false);
  });

  it("is checked again when the page is switched on, and against Duitku's minimum price", async () => {
    const id = await page("Halaman Mati");
    await save("sandbox");
    await use(id, "duitku");
    await as(() => updateLandingPageSettings(rt.sql, "production", id, { programId, gateway: "duitku", active: false, adnetIds: [] }));
    await as(() => clearDuitkuCredentials(rt.sql, settings, "sandbox"));
    await expect(use(id, "duitku")).rejects.toThrow(/Save Duitku's sandbox/);
    await save("sandbox");
    await root`UPDATE products SET price_idr = 9999 WHERE id = (SELECT product_id FROM programs WHERE id = ${programId})`;
    await expect(use(id, "duitku")).rejects.toThrow(/from Rp 10\.000/);
    await root`UPDATE products SET price_idr = 49000 WHERE id = (SELECT product_id FROM programs WHERE id = ${programId})`;
  });

  it("keeps the key while recent orders still have to be checked at Duitku", async () => {
    const id = await page("Halaman Lama");
    await save("sandbox");
    const publicId = `dk${suffix()}${suffix()}${suffix()}`.slice(0, 22);
    const [order] = await root<{ id: string }[]>`
      INSERT INTO orders (public_id, order_code, landing_page_id, program_id, product_id, buyer_name, buyer_phone, buyer_email, buyer_key, amount_idr, expires_at)
      SELECT ${publicId}, ${Array.from({ length: 10 }, () => "0123456789ABCDEFGHJKMNPQRSTVWXYZ".charAt(Math.floor(Math.random() * 32))).join("")}, ${id}, p.id, p.product_id, 'B', '+6281234567801', 'b@example.test', ${Buffer.alloc(32, 3)}, 49000, now() + interval '1 hour' FROM programs p WHERE p.id = ${programId} RETURNING id`;
    await root`INSERT INTO midtrans_attempts (order_id, n, midtrans_order_id, gateway) VALUES (${order?.id ?? ""}, 1, ${`${publicId}-1`}, 'duitku')`;
    await expect(as(() => clearDuitkuCredentials(rt.sql, settings, "sandbox"))).rejects.toThrow(/last 7 days/);
    await root`UPDATE midtrans_attempts SET created_at = now() - interval '8 days' WHERE order_id = ${order?.id ?? ""}`;
    await as(() => clearDuitkuCredentials(rt.sql, settings, "sandbox"));
    expect((await duitkuStatus(rt.sql, "sandbox")).set).toBe(false);
  });
});
