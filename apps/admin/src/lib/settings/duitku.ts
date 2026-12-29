// Duitku's merchant code and API key (Owner only: midtrans.edit, the permission of every payment gateway secret). One pair per environment,
// one sealed payment-scope secret each (duitku.<env>.credentials), so a code and a key can never be of two projects by a half save. The
// environment itself is the deployment's, switched on the Midtrans page for both gateways. Which landing page uses Duitku is chosen on the
// Landing pages page; which methods buyers see, in Duitku's own dashboard (docs/spikes/duitku.md).
import { duitkuCredentialsSecret } from "@ebooktrivia/adapters";
import { SECRET_NAMES } from "@ebooktrivia/db";
import { type Tx, withAudit } from "../audit.ts";
import type { Sql } from "../db.ts";
import { auditedChange, CONCURRENT_SAVE } from "./audited.ts";
import type { SettingsConfig } from "./env.ts";
import { InvalidInput } from "./fields.ts";
import { getMidtransSettings, type MidtransEnvironment, SANDBOX_ONLY } from "./midtrans.ts";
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
  const current = (await getMidtransSettings(sql, settings.mode)).environment;
  await withAudit(sql, async (tx, audit) => {
    const pages = environment === current ? await duitkuPages(tx) : [];
    if (pages.length > 0) throw new InvalidInput(`These landing pages use Duitku: ${pages.join(", ")}. Switch them to Midtrans before removing the key.`);
    await clearSecret(tx, audit, target(environment));
  });
}

export const duitkuStatus = (sql: Sql | Tx, environment: MidtransEnvironment): Promise<SecretStatus> => secretStatus(sql, target(environment));
