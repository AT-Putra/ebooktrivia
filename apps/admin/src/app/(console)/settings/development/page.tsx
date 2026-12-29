import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { csLocalPhone, DEV_PASSWORD_MIN } from "@ebooktrivia/core";
import { Badge } from "@ebooktrivia/ui/components/badge";
import { Card, CardDescription, CardTitle } from "@ebooktrivia/ui/components/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@ebooktrivia/ui/components/table";
import { ActionForm } from "../../../../components/settings/action-form.tsx";
import { PageHeading, TextField } from "../../../../components/settings/fields.tsx";
import { formatWibStamp } from "../../../../lib/format.ts";
import { requireAdmin } from "../../../../lib/next/require-admin.ts";
import { getRuntime } from "../../../../lib/next/runtime.ts";
import { devPasswordSetAt, listTesters } from "../../../../lib/settings/development.ts";
import { resetTesterAction, saveDevPasswordAction } from "./actions.ts";

export const metadata: Metadata = { title: "Development mode | Admin Console" };

/** Owner only, and only in the development copy: who may look at it, and testers who want to start over. */
export default async function DevelopmentPage() {
  await requireAdmin({ permission: "app_settings.edit" });
  const rt = await getRuntime();
  if (rt.settings.mode !== "development") notFound();
  const [setAt, testers] = await Promise.all([devPasswordSetAt(rt.sql), listTesters(rt.sql)]);
  return (
    <>
      <PageHeading
        title="Development mode"
        description="This copy never touches production: payments are always sandbox, and the program, prizes and leaderboard are copied from production every minute. Changes to that copied content here are overwritten."
      />
      <Card>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-base">Shared password</CardTitle>
          <Badge variant={setAt === null ? "warning" : "success"} data-testid="dev-password-status">
            {setAt === null ? "Not set: nobody can enter" : `Set ${formatWibStamp(setAt)}`}
          </Badge>
        </div>
        <CardDescription>
          Everyone you give it to can open the development landing page
          {rt.settings.domain === null ? "" : `, https://landing.${rt.settings.domain}/`}. To take access away from one person, save a new password: it signs everyone out.
        </CardDescription>
        <ActionForm inlineActions action={saveDevPasswordAction} submitLabel="Save password" className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end" testId="dev-password-form">
          <TextField id="dev-password" name="password" label="New shared password" type="password" autoComplete="new-password" maxLength={128} hint={`At least ${String(DEV_PASSWORD_MIN)} characters. It cannot be shown again.`} />
        </ActionForm>
      </Card>
      <Card>
        <CardTitle className="text-base">Testers</CardTitle>
        <CardDescription>Everyone who placed a test order here. Reset deletes that person&rsquo;s test orders and trivia answers, so they can buy and play from the start.</CardDescription>
        {testers.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="no-testers">
            Nobody has placed a test order yet.
          </p>
        ) : (
          <Table aria-label="Testers">
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>WhatsApp</TableHead>
                <TableHead className="text-right">Paid / orders</TableHead>
                <TableHead className="text-right">Sets played</TableHead>
                <TableHead>Last order</TableHead>
                <TableHead className="text-right">Action</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {testers.map((t) => (
                <TableRow key={t.phone}>
                  <TableCell className="font-medium">{t.name}</TableCell>
                  <TableCell className="tabular">{csLocalPhone(t.phone)}</TableCell>
                  <TableCell className="text-right tabular">{`${String(t.paid)} / ${String(t.orders)}`}</TableCell>
                  <TableCell className="text-right tabular">{t.setsPlayed}</TableCell>
                  <TableCell>{formatWibStamp(t.lastOrderAt)}</TableCell>
                  <TableCell className="text-right">
                    {t.resetting ? (
                      <Badge variant="secondary">Resetting</Badge>
                    ) : (
                      <ActionForm inlineActions action={resetTesterAction} submitLabel="Reset" variant="outline" className="flex justify-end" confirm={{ warning: `Delete the test orders and answers of ${t.name}?`, yesLabel: "Yes, reset" }}>
                        <input type="hidden" name="phone" value={t.phone} />
                      </ActionForm>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
    </>
  );
}
