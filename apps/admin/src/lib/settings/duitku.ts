// Duitku's merchant code and API key (Owner only: midtrans.edit, the permission of every payment gateway secret). One pair per environment,
// one sealed payment-scope secret each (duitku.<env>.credentials), so a code and a key can never be of two projects by a half save. The
// environment itself is the deployment's, switched on the Midtrans page for both gateways. Which landing page uses Duitku is chosen on the
// Landing pages page; which methods buyers see, in Duitku's own dashboard (docs/spikes/duitku.md).
import { duitkuCredentialsSecret } from "@ebooktrivia/adapters";
import { type AppMode, RECONCILE_WINDOW_DAYS } from "@ebooktrivia/core";
import { SECRET_NAMES } from "@ebooktrivia/db";
import { type Tx, withAudit } from "../audit.ts";
import type { Sql } from "../db.ts";
import { auditedChange, CONCURRENT_SAVE } from "./audited.ts";
import type { SettingsConfig } from "./env.ts";
import { InvalidInput } from "./fields.ts";
import { lockEnvironment, type MidtransEnvironment, SANDBOX_ONLY } from "./midtrans.ts";
import { clearSecret, parseSecret, requireSealer, secretStatus, type SecretStatus, writeSecret } from "./secrets.ts";

const target = (environment: MidtransEnvironment) => ({ scope: "payment", name: SECRET_NAMES.duitkuCredentials(environment), adnetId: null }) as const;

export async function setDuitkuCredentials(sql: Sql, settings: SettingsConfig, environment: MidtransEnvironment, input: { readonly merchantCode: string; readonly apiKey: string }): Promise<void> {
  if (settings.mode === "development" && environment === "production") throw new InvalidInput(SANDBOX_ONLY);
  const sealer = requireSealer(settings, "payment");
  const merchantCode = input.merchantCode.trim();
  if (!/^[A-Za-z0-9]{3,30}$/.test(merchantCode)) throw new InvalidInput("The merchant code is letters and digits, e.g. DS12345.");
  const apiKey = parseSecret(input.apiKey);
  if (!/^[A-Za-z0-9]{16,128}$/.test(apiKey)) throw new InvalidInput("The API key is at least 16 letters and digits. Copy it from the project page of the Duitku dashboard.");
  await auditedChange(
    sql,
    async (tx, audit) => {
      await writeSecret(tx, audit, sealer, { ...target(environment), boundHost: null }, duitkuCredentialsSecret({ merchantCode, apiKey }));
    },
    { "23505": CONCURRENT_SAVE },
  );
}

/** Names of the active landing pages that send buyers to Duitku. */
export async function duitkuPages(sql: Sql | Tx): Promise<string[]> {
  return (await sql<{ name: string }[]>`SELECT name FROM public.landing_pages WHERE gateway = 'duitku' AND active ORDER BY name`).map((r) => r.name);
}

export async function clearDuitkuCredentials(sql: Sql, settings: SettingsConfig, environment: MidtransEnvironment): Promise<void> {
  await withAudit(sql, async (tx, audit) => {
    if (environment === (await lockEnvironment(tx, settings.mode))) {
      const pages = await duitkuPages(tx);
      if (pages.length > 0) throw new InvalidInput(`These landing pages use Duitku: ${pages.join(", ")}. Switch them to Midtrans before removing the key.`);
      const [recent] = await tx<{ n: number }[]>`
        SELECT count(*)::integer AS n FROM public.midtrans_attempts WHERE gateway = 'duitku' AND created_at > now() - make_interval(days => ${RECONCILE_WINDOW_DAYS})`;
      if ((recent?.n ?? 0) > 0) throw new InvalidInput(`Orders of the last ${String(RECONCILE_WINDOW_DAYS)} days went to Duitku: the key is still needed to see whether they were paid. Remove it later, or save a new key over it.`);
    }
    await clearSecret(tx, audit, target(environment));
  });
}

/** Duitku's own minimum for one payment (docs/spikes/duitku.md). */
export const DUITKU_MIN_IDR = 10_000;

/** Refuses a landing page on Duitku that could not take an order: no key for the current environment, or a price below Duitku's minimum. */
export async function requireDuitku(tx: Tx, mode: AppMode, programId: string): Promise<void> {
  const environment = await lockEnvironment(tx, mode);
  if (!(await duitkuStatus(tx, environment)).set) throw new InvalidInput(`Save Duitku's ${environment} merchant code and API key before a landing page uses it.`);
  const [product] = await tx<{ price: string }[]>`SELECT pr.price_idr::text AS price FROM public.programs p JOIN public.products pr ON pr.id = p.product_id WHERE p.id = ${programId}`;
  if (product !== undefined && Number(product.price) < DUITKU_MIN_IDR) throw new InvalidInput(`Duitku takes payments from Rp ${DUITKU_MIN_IDR.toLocaleString("id-ID")}; the product of this program costs less.`);
}

export const duitkuStatus = (sql: Sql | Tx, environment: MidtransEnvironment): Promise<SecretStatus> => secretStatus(sql, target(environment));
