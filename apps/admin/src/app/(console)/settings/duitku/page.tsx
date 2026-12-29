import type { Metadata } from "next";
import Link from "next/link";
import { Badge } from "@ebooktrivia/ui/components/badge";
import { Card, CardDescription, CardTitle } from "@ebooktrivia/ui/components/card";
import { ActionForm } from "../../../../components/settings/action-form.tsx";
import { PageHeading, SecretBadge, TextField } from "../../../../components/settings/fields.tsx";
import { GatewayHealthBadge } from "../../../../components/settings/gateway-health.tsx";
import { requireAdmin } from "../../../../lib/next/require-admin.ts";
import { getRuntime } from "../../../../lib/next/runtime.ts";
import { duitkuPages, duitkuStatus } from "../../../../lib/settings/duitku.ts";
import { getMidtransSettings, MIDTRANS_ENVIRONMENTS } from "../../../../lib/settings/midtrans.ts";
import { clearDuitkuCredentialsAction, setDuitkuCredentialsAction } from "./actions.ts";

export const metadata: Metadata = { title: "Duitku | Admin Console" };

/** Owner only: the merchant code and API key of each environment. */
export default async function DuitkuPage() {
  await requireAdmin({ permission: "midtrans.edit" });
  const rt = await getRuntime();
  const { environment } = await getMidtransSettings(rt.sql, rt.settings.mode);
  const environments = rt.settings.mode === "development" ? (["sandbox"] as const) : MIDTRANS_ENVIRONMENTS;
  const [pages, ...statuses] = await Promise.all([duitkuPages(rt.sql), ...environments.map((env) => duitkuStatus(rt.sql, env))]);
  const sealing = rt.settings.sealer?.scopes.includes("payment") === true;
  return (
    <>
      <PageHeading title="Duitku" description="Duitku POP payments: the buyer pays on Duitku's own page, as with Midtrans Snap." />
      <Card>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base">In use</CardTitle>
          <Badge variant={environment === "production" ? "success" : "warning"} data-testid="duitku-env">
            {environment === "production" ? "Production" : "Sandbox"}
          </Badge>
          <GatewayHealthBadge sql={rt.sql} gateway="duitku" />
        </div>
        <CardDescription data-testid="duitku-pages">
          {pages.length === 0 ? "No active landing page uses Duitku." : `Landing pages that use Duitku: ${pages.join(", ")}.`} Choose the gateway of a page under{" "}
          <Link href="/settings/landing-pages" className="underline underline-offset-4">
            Landing pages
          </Link>
          . While one gateway does not take payments, new orders of its pages go to the other one. The payment methods buyers see are switched on and off in Duitku&rsquo;s dashboard. Refunds are made there too, but we do not see them: the order stays paid here.
        </CardDescription>
      </Card>
      <Card>
        <CardTitle className="text-base">Merchant code and API key</CardTitle>
        <CardDescription>Write-only: the console can never show a saved key, only that it is set and its last 4 characters. Both are on the project page of the Duitku dashboard.</CardDescription>
        {environments.map((env, i) => {
          const status = statuses[i];
          if (status === undefined) return null;
          return (
            <div key={env} className="flex flex-col gap-2 border-t pt-3" data-testid={`duitku-key-${env}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{env === "sandbox" ? "Sandbox" : "Production"}</span>
                <SecretBadge status={status} testId={`duitku-key-${env}-status`} />
              </div>
              {sealing ? (
                <ActionForm action={setDuitkuCredentialsAction} submitLabel="Save code and key" variant="secondary" className="grid gap-3 sm:grid-cols-2">
                  <input type="hidden" name="environment" value={env} />
                  <TextField id={`dk-code-${env}`} name="merchantCode" label={`${env === "sandbox" ? "Sandbox" : "Production"} merchant code`} maxLength={30} placeholder="DS12345" autoComplete="off" />
                  <TextField id={`dk-key-${env}`} name="apiKey" label={`New ${env} API key`} type="password" autoComplete="new-password" maxLength={128} />
                </ActionForm>
              ) : (
                <CardDescription>Keys cannot be saved: the payment sealing key is not configured on the server.</CardDescription>
              )}
              {status.set ? (
                <ActionForm action={clearDuitkuCredentialsAction} submitLabel="Remove code and key" variant="outline">
                  <input type="hidden" name="environment" value={env} />
                </ActionForm>
              ) : null}
            </div>
          );
        })}
      </Card>
    </>
  );
}
