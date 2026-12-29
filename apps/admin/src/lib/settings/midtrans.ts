// Midtrans (AC-S10; US-017). Owner only (midtrans.edit: gateway secrets and fees).
//   - environment: sandbox or production (app_settings midtrans.environment), of this gateway and of Duitku (duitku.ts). Switching to
//     production needs the production server key; every switch is audited (plan M11 go-live);
//   - enabled methods: the Snap `enabled_payments` codes offered to buyers (midtrans.enabled_methods): the Owner's per-method
//     switch (Owner D11; default ON except shopeepay, bri_va, cimb_va and kredivo, see sql/seed.sql); the checkout sends ONLY
//     these, and answers 503 when none is enabled;
//   - per-method gateway fee: flat whole rupiah + a percentage in basis points
//     (midtrans.fees = { method: { flat_idr, percent_bps } }, @ebooktrivia/core gatewayFeeIdr), for
//     the ROI report; the buyer always pays the product price;
//   - server keys: one per environment, sealed payment-scope secrets (midtrans.<env>.server_key).
//     A sandbox key must look like a sandbox key and a production key like a production key, so the
//     two cannot be swapped by mistake.
// The development copy (EBT_APP_MODE) is locked to the sandbox: the switch and the production key are refused here, and the checkout,
// the webhook and the worker ignore the stored environment anyway (core gatewayEnvironment).
// None of these values is secret except the keys (public_rw reads app_settings).
import { type AppMode, BPS_PER_UNIT, gatewayEnvironment, MIDTRANS_METHODS, type MidtransMethod } from "@ebooktrivia/core";
import { SECRET_NAMES } from "@ebooktrivia/db";
import type postgres from "postgres";
import { type AuditRecorder, type FieldKind, type Tx, withAudit } from "../audit.ts";
import { auditedChange, CONCURRENT_SAVE } from "./audited.ts";
import type { Sql } from "../db.ts";
import type { SettingsConfig } from "./env.ts";
import { formValue, InvalidInput, wholeNumber } from "./fields.ts";
import { clearSecret, parseSecret, requireSealer, secretStatus, type SecretStatus, writeSecret } from "./secrets.ts";

export const MIDTRANS_ENVIRONMENTS = ["sandbox", "production"] as const;
export type MidtransEnvironment = (typeof MIDTRANS_ENVIRONMENTS)[number];

/** Snap enabled_payments codes offered in the console: one list in @ebooktrivia/core (what the sandbox offered is in docs/spikes/R12.md). */
export { MIDTRANS_METHODS, type MidtransMethod };
const METHOD_CODES: readonly string[] = MIDTRANS_METHODS.map((m) => m.code);

export const MAX_FLAT_FEE_IDR = 10_000_000;

export interface MethodFee {
  readonly flat_idr: number;
  readonly percent_bps: number;
}

export interface MidtransSettings {
  readonly environment: MidtransEnvironment;
  readonly enabledMethods: readonly MidtransMethod[];
  readonly fees: Readonly<Partial<Record<MidtransMethod, MethodFee>>>;
}

/** The deployment's environment, locked until the caller's transaction ends, so a switch cannot happen under a check that depends on it. */
export const lockEnvironment = async (tx: Tx, mode: AppMode): Promise<MidtransEnvironment> => (await readSettings(tx, true, mode)).environment;

const SETTING_FIELDS: Readonly<Record<string, FieldKind>> = { value: "value" };
const KEY_PREFIX: Readonly<Record<MidtransEnvironment, RegExp>> = {
  sandbox: /^SB-Mid-server-[A-Za-z0-9_-]{8,120}$/,
  production: /^Mid-server-[A-Za-z0-9_-]{8,120}$/,
};

export function parseEnvironment(value: string): MidtransEnvironment {
  if (value !== "sandbox" && value !== "production") throw new InvalidInput("Choose sandbox or production.");
  return value;
}

/** "0.7" -> 70 bp. Up to two decimals, 0 % .. 100 %; integer arithmetic only. */
export function percentToBps(raw: string): number {
  const match = /^(\d{1,3})(?:[.,](\d{1,2}))?$/.exec(raw.trim() === "" ? "0" : raw.trim());
  if (match === null) throw new InvalidInput("A percentage fee is 0 to 100 with up to two decimals, e.g. 0.7.");
  const bps = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  if (bps > BPS_PER_UNIT) throw new InvalidInput("A percentage fee is 0 to 100 with up to two decimals, e.g. 0.7.");
  return bps;
}

export const bpsToPercent = (bps: number): string => `${String(Math.trunc(bps / 100))}${bps % 100 === 0 ? "" : `.${String(bps % 100).padStart(2, "0").replace(/0$/, "")}`}`;

/**
 * Enabled methods and the fee of EVERY method row, ticked or not ("method:<code>", "flat:<code>", "percent:<code>"): a method that is
 * switched off can be given (or keep) a fee, which the ROI report still uses for its old orders. Which rows are saved is decided by
 * updateMethodsAndFees.
 */
export function parseMethodsAndFees(form: FormData): Pick<MidtransSettings, "enabledMethods" | "fees"> {
  const enabledMethods = MIDTRANS_METHODS.map((m) => m.code).filter((code) => form.get(`method:${code}`) === "on");
  if (enabledMethods.length === 0) throw new InvalidInput("Enable at least one payment method.");
  const fees: Partial<Record<MidtransMethod, MethodFee>> = {};
  for (const { code } of MIDTRANS_METHODS) {
    const flatRaw = formValue(form, `flat:${code}`).replace(/[.\s]/g, "");
    fees[code] = {
      flat_idr: wholeNumber(flatRaw === "" ? "0" : flatRaw, `The flat fee is 0 to ${MAX_FLAT_FEE_IDR.toLocaleString("en-US")} rupiah.`, { min: 0, max: MAX_FLAT_FEE_IDR }),
      percent_bps: percentToBps(formValue(form, `percent:${code}`)),
    };
  }
  return { enabledMethods, fees };
}

function parseStored(rows: readonly { key: string; value: unknown }[], mode: AppMode): MidtransSettings {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const env = gatewayEnvironment(byKey.get("midtrans.environment"), mode);
  const methods = byKey.get("midtrans.enabled_methods");
  const fees = byKey.get("midtrans.fees");
  const enabledMethods = Array.isArray(methods) ? methods.filter((m): m is MidtransMethod => typeof m === "string" && METHOD_CODES.includes(m)) : [];
  const parsedFees: Partial<Record<MidtransMethod, MethodFee>> = {};
  if (typeof fees === "object" && fees !== null) {
    for (const [code, fee] of Object.entries(fees as Record<string, unknown>)) {
      const f = fee as Partial<MethodFee> | null;
      if (METHOD_CODES.includes(code) && Number.isSafeInteger(f?.flat_idr) && Number.isSafeInteger(f?.percent_bps)) {
        parsedFees[code as MidtransMethod] = { flat_idr: f?.flat_idr ?? 0, percent_bps: f?.percent_bps ?? 0 };
      }
    }
  }
  return { environment: env === "production" ? "production" : "sandbox", enabledMethods, fees: parsedFees };
}

async function readSettings(sql: Sql | Tx, lock: boolean, mode: AppMode = "production"): Promise<MidtransSettings> {
  const rows = lock
    ? await sql<{ key: string; value: unknown }[]>`SELECT key, value FROM public.app_settings WHERE key LIKE 'midtrans.%' FOR UPDATE`
    : await sql<{ key: string; value: unknown }[]>`SELECT key, value FROM public.app_settings WHERE key LIKE 'midtrans.%'`;
  return parseStored(rows, mode);
}

export const getMidtransSettings = (sql: Sql, mode: AppMode): Promise<MidtransSettings> => readSettings(sql, false, mode);

export const SANDBOX_ONLY = "Development mode always uses the sandbox.";

async function putSetting(tx: Tx, audit: AuditRecorder, adminUserId: string, key: string, before: unknown, after: postgres.JSONValue): Promise<void> {
  await tx`
    INSERT INTO public.app_settings (key, value, updated_by_admin_user_id, updated_at)
    VALUES (${key}, ${tx.json(after)}, ${adminUserId}, clock_timestamp())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_admin_user_id = EXCLUDED.updated_by_admin_user_id, updated_at = EXCLUDED.updated_at`;
  audit({ action: "app_setting.update", entityType: "app_setting", entityId: key, fields: SETTING_FIELDS, before: { value: before }, after: { value: after } });
}

/**
 * Saves which methods Snap offers (the Owner's per-method switch, Owner D11) and their fees; both changes are audited. The fee of a method
 * switched OFF is saved like any other (the form submits every row): the ROI report prices an old order by its payment_type, and dropping
 * the fee would turn every order ever paid with that method into "fee missing" (reports ignore the enabled list, they read the fees only).
 * A row that is NOT ticked, has nothing typed (0 + 0 %) and has no fee saved yet stays "not configured": storing it as 0 would make the
 * report call such a payment free instead of "fee missing". A fee already saved is kept even if it is now 0 and the row is not ticked.
 */
export async function updateMethodsAndFees(sql: Sql, adminUserId: string, input: Pick<MidtransSettings, "enabledMethods" | "fees">): Promise<void> {
  await withAudit(sql, async (tx, audit) => {
    const before = await readSettings(tx, true);
    const enabled = new Set<string>(input.enabledMethods);
    const fees: Partial<Record<MidtransMethod, MethodFee>> = {};
    for (const code of METHOD_CODES as readonly MidtransMethod[]) {
      const stored = before.fees[code];
      const fee = input.fees[code] ?? stored;
      if (fee !== undefined && (enabled.has(code) || fee.flat_idr > 0 || fee.percent_bps > 0 || stored !== undefined)) fees[code] = fee;
    }
    await putSetting(tx, audit, adminUserId, "midtrans.enabled_methods", before.enabledMethods, [...input.enabledMethods]);
    await putSetting(tx, audit, adminUserId, "midtrans.fees", before.fees, fees);
  });
}

export async function setEnvironment(sql: Sql, mode: AppMode, adminUserId: string, environment: MidtransEnvironment): Promise<void> {
  if (mode === "development") throw new InvalidInput(SANDBOX_ONLY);
  await withAudit(sql, async (tx, audit) => {
    const before = await readSettings(tx, true);
    if (before.environment === environment) throw new InvalidInput(`Midtrans already runs in ${environment}.`);
    if (environment === "production") {
      const key = await secretStatus(tx, { scope: "payment", name: SECRET_NAMES.midtransServerKey("production"), adnetId: null });
      if (!key.set) throw new InvalidInput("Save the production server key before switching to production.");
      // The environment is one for both gateways: a page on Duitku would take no orders without Duitku's production key.
      const duitku = await secretStatus(tx, { scope: "payment", name: SECRET_NAMES.duitkuCredentials("production"), adnetId: null });
      const pages = duitku.set ? [] : await tx<{ name: string }[]>`SELECT name FROM public.landing_pages WHERE gateway = 'duitku' AND active ORDER BY name`;
      if (pages.length > 0) throw new InvalidInput(`Save Duitku's production key first, or switch these landing pages to Midtrans: ${pages.map((p) => p.name).join(", ")}.`);
    }
    await putSetting(tx, audit, adminUserId, "midtrans.environment", before.environment, environment);
  });
}

export function parseServerKey(environment: MidtransEnvironment, raw: string): string {
  const key = parseSecret(raw);
  if (!KEY_PREFIX[environment].test(key)) {
    throw new InvalidInput(environment === "sandbox" ? "A sandbox server key starts with SB-Mid-server-." : "A production server key starts with Mid-server- (not SB-Mid-server-).");
  }
  return key;
}

export async function setServerKey(sql: Sql, settings: SettingsConfig, environment: MidtransEnvironment, raw: string): Promise<void> {
  if (settings.mode === "development" && environment === "production") throw new InvalidInput(SANDBOX_ONLY);
  const sealer = requireSealer(settings, "payment");
  const key = parseServerKey(environment, raw);
  await auditedChange(
    sql,
    async (tx, audit) => {
      await writeSecret(tx, audit, sealer, { scope: "payment", name: SECRET_NAMES.midtransServerKey(environment), adnetId: null, boundHost: null }, key);
    },
    { "23505": CONCURRENT_SAVE },
  );
}

export async function clearServerKey(sql: Sql, environment: MidtransEnvironment): Promise<void> {
  await withAudit(sql, async (tx, audit) => {
    const current = await readSettings(tx, true);
    if (current.environment === environment) throw new InvalidInput(`The ${environment} key is in use: switch environments before removing it.`);
    await clearSecret(tx, audit, { scope: "payment", name: SECRET_NAMES.midtransServerKey(environment), adnetId: null });
  });
}

export async function serverKeyStatuses(sql: Sql): Promise<Readonly<Record<MidtransEnvironment, SecretStatus>>> {
  return {
    sandbox: await secretStatus(sql, { scope: "payment", name: SECRET_NAMES.midtransServerKey("sandbox"), adnetId: null }),
    production: await secretStatus(sql, { scope: "payment", name: SECRET_NAMES.midtransServerKey("production"), adnetId: null }),
  };
}
