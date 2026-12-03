import type { Metadata } from "next";
import { Fragment } from "react";
import { WhatsappLogoIcon } from "@phosphor-icons/react/ssr";
import { PAID_PAGE_DEFAULTS, PAID_PAGE_LIMITS } from "@ebooktrivia/core";
import { Badge } from "@ebooktrivia/ui/components/badge";
import { Button } from "@ebooktrivia/ui/components/button";
import { Card, CardDescription, CardTitle } from "@ebooktrivia/ui/components/card";
import { ActionForm } from "../../../../components/settings/action-form.tsx";
import { DeletedNotice } from "../../../../components/settings/deleted-notice.tsx";
import { PageHeading, SelectField, TextArea, TextField } from "../../../../components/settings/fields.tsx";
import { requireAdmin } from "../../../../lib/next/require-admin.ts";
import { getRuntime } from "../../../../lib/next/runtime.ts";
import { can } from "../../../../lib/policy.ts";
import { param, type Query } from "../../../../lib/reports/common.ts";
import { isOpenerKey, listTemplates, listTestRecipients, OPENER_MAX_WORDINGS, OPENER_MIN_WORDINGS, TEST_RECIPIENT_MAX, TEST_SEND_CAPS, templateEntry } from "../../../../lib/settings/templates.ts";
import { getPaidPageWording } from "../../../../lib/settings/paid-page.ts";
import { activeSessions } from "../../../../lib/settings/waha.ts";
import { addOpenerWordingAction, addTestRecipientAction, previewTemplateAction, savePaidPageAction, removeOpenerWordingAction, removeTestRecipientAction, testSendTemplateAction, updateTemplateAction } from "./actions.ts";
import { TemplateEditor } from "./template-editor.tsx";

export const metadata: Metadata = { title: "Message templates | Admin Console" };

const WIB = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" });
const TEST_STATUS: Readonly<Record<string, "warning" | "info" | "success" | "destructive">> = { pending: "warning", sending: "info", sent: "success", failed: "destructive" };

/** What `?deleted=` may say: one fixed text, nothing of the query is ever echoed. */
const deletedText = (asked: string): string | undefined => (asked === "wording" ? "Wording removed." : undefined);

/** WhatsApp and e-mail templates (Bahasa Indonesia): edit, preview, test-send (a worker job); add and remove opener wordings. */
export default async function TemplatesPage({ searchParams }: { searchParams: Promise<Query> }) {
  const admin = await requireAdmin({ permission: "message_template.edit" });
  const rt = await getRuntime();
  const [templates, sessions, recipients, paid] = await Promise.all([listTemplates(rt.sql), activeSessions(rt.sql), listTestRecipients(rt.sql), getPaidPageWording(rt.sql)]);
  const paidIsDefault = paid.body === PAID_PAGE_DEFAULTS.body && paid.button === PAID_PAGE_DEFAULTS.button && paid.note === PAID_PAGE_DEFAULTS.note;
  const testSend = can(admin.role, "message_template.test_send");
  const manageRecipients = can(admin.role, "test_recipient.manage");
  const deleted = deletedText(param(await searchParams, "deleted"));
  const openers = templates.filter((t) => isOpenerKey(t.key));
  return (
    <>
      <PageHeading
        title="Message templates"
        description={`Variables: {nama} {judul_ebook} {order_id} {link_trivia} {play_trivia} {kode_otp} {sapaan} {cs_whatsapp} {cs_email}, as each template allows. {link_trivia} is a sign-in link that works once; {play_trivia} is the trivia home page (https://play.<your domain>/), which the buyer can open any number of times and signs in with a WhatsApp code. {cs_whatsapp} and {cs_email} are the customer service contact (Settings, Customer service) and only the ebook delivery texts have them; one that is not set renders as nothing, so word the sentence to read well without it. In a WhatsApp text, [[Halo|Hai]] is replaced by one of its 2 to 5 options, picked at random for each message. Test messages use sample values (never a real code or link): e-mail goes to your login address, WhatsApp to the Owner's test numbers; at most ${String(TEST_SEND_CAPS.perAdminHour)} per hour and ${String(TEST_SEND_CAPS.perAdminDay)} per day each.`}
      />
      {deleted === undefined ? null : <DeletedNotice text={deleted} />}
      <Card data-testid="paid-page-card">
        <CardTitle className="text-base">Page after payment</CardTitle>
        <CardDescription>
          What the order page tells a buyer once the payment succeeded, for every program. The big button opens a chat with our WhatsApp number with the order code
          already typed, so our number answers with the ebook PDF and the trivia login (the buyer writes first: no opener is needed). The pre-filled message and the
          small &quot;Sudah dapat akses? Masuk ke Trivia&quot; link under it are fixed. Plain text, one line each.
        </CardDescription>
        <div className="grid gap-4 lg:grid-cols-[1fr_20rem]">
          <ActionForm
            action={savePaidPageAction}
            submitLabel="Save page texts"
            testId="paid-page-form"
            className="flex flex-col gap-3"
            resetOnSuccess
            extra={
              paidIsDefault ? null : (
                <Button type="submit" name="reset" value="1" formNoValidate variant="outline" size="sm" data-testid="paid-page-reset">
                  Reset to the default texts
                </Button>
              )
            }
          >
            <TextArea id="paid-body" name="body" label="Text under the title" rows={4} defaultValue={paid.body} required minLength={PAID_PAGE_LIMITS.body.min} maxLength={PAID_PAGE_LIMITS.body.max} hint={`${String(PAID_PAGE_LIMITS.body.min)} to ${String(PAID_PAGE_LIMITS.body.max)} characters.`} />
            <TextField id="paid-button" name="button" label="Button" defaultValue={paid.button} maxLength={PAID_PAGE_LIMITS.button.max} hint={`${String(PAID_PAGE_LIMITS.button.min)} to ${String(PAID_PAGE_LIMITS.button.max)} characters.`} />
            <TextField id="paid-note" name="note" label="Line under the button" defaultValue={paid.note} required={false} maxLength={PAID_PAGE_LIMITS.note.max} hint={`Up to ${String(PAID_PAGE_LIMITS.note.max)} characters; empty shows nothing.`} />
          </ActionForm>
          <figure className="flex flex-col gap-2" data-testid="paid-page-preview">
            <figcaption className="text-xs font-medium text-muted-foreground">Saved texts, as a buyer sees them</figcaption>
            <div className="flex flex-col gap-3 rounded-xl border bg-muted p-4 text-center">
              <p className="font-semibold">Pembayaran berhasil</p>
              <p className="text-sm">{paid.body}</p>
              <span className="flex min-h-11 items-center justify-center gap-2 rounded-lg bg-buyer-cta px-3 py-2 text-sm font-semibold text-on-buyer-cta">
                <WhatsappLogoIcon aria-hidden="true" size={18} weight="fill" />
                {paid.button}
              </span>
              {paid.note === "" ? null : <p className="text-xs text-muted-foreground">{paid.note}</p>}
              <p className="text-xs text-muted-foreground">
                Sudah dapat akses? <span className="underline">Masuk ke Trivia</span>
              </p>
            </div>
          </figure>
        </div>
      </Card>
      {manageRecipients ? (
        <Card data-testid="test-recipients">
          <CardTitle className="text-base">WhatsApp test numbers</CardTitle>
          <CardDescription>The only numbers a WhatsApp test-send may go to (at most {TEST_RECIPIENT_MAX}). Every change is audited.</CardDescription>
          <ul className="flex flex-col gap-2">
            {recipients.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-3">
                <span className="text-sm">{r.label}</span>
                <span className="font-mono text-xs">{r.masked}</span>
                <ActionForm action={removeTestRecipientAction} submitLabel="Remove" variant="outline" className="flex items-center gap-2">
                  <input type="hidden" name="testRecipientId" value={r.id} />
                </ActionForm>
              </li>
            ))}
          </ul>
          {recipients.length < TEST_RECIPIENT_MAX ? (
            <ActionForm inlineActions action={addTestRecipientAction} submitLabel="Add test number" variant="secondary" className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
              <TextField id="test-recipient-phone" name="phone" label="WhatsApp number" inputMode="tel" maxLength={32} />
              <TextField id="test-recipient-label" name="label" label="Label" maxLength={60} placeholder="Owner phone" />
            </ActionForm>
          ) : null}
        </Card>
      ) : null}
      {templates.map((template) => {
        const entry = templateEntry(template.key);
        const opener = isOpenerKey(template.key);
        return (
          <Fragment key={template.id}>
            {template.id === openers[0]?.id ? (
              <Card data-testid="opener-wordings">
                <CardTitle className="text-base">WhatsApp opener wordings</CardTitle>
                <CardDescription>
                  {openers.length} of at most {OPENER_MAX_WORDINGS} (at least {OPENER_MIN_WORDINGS}). Each opener to a new buyer uses one wording at random, and a number never repeats one of its last 3. Use {"{sapaan}"} for a greeting and [[a|b]] for a random choice.
                </CardDescription>
                {openers.length < OPENER_MAX_WORDINGS ? (
                  <ActionForm action={addOpenerWordingAction} submitLabel="Add wording" variant="secondary" testId="opener-add" resetOnSuccess>
                    <TextArea id="new-opener-body" name="body" label="New wording" rows={3} hint="Checked like an edit, then added at the end of the list as the next wording number." />
                  </ActionForm>
                ) : (
                  <CardDescription>That is the most there can be: remove one before adding another.</CardDescription>
                )}
              </Card>
            ) : null}
            <Card data-testid={`template-${template.key}-${template.channel}`}>
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle id={`template-title-${template.id}`} className="text-base">
                  {entry?.label ?? template.key}
                </CardTitle>
                <Badge variant="secondary">{template.channel === "email" ? "E-mail" : "WhatsApp"}</Badge>
              </div>
              <CardDescription>Allowed: {entry?.variables.map((v) => `{${v}}`).join(" ")}</CardDescription>
              <TemplateEditor template={template} save={updateTemplateAction} previewAction={previewTemplateAction} />
              {opener ? (
                <div className="flex flex-col gap-2 border-t pt-4">
                  {openers.length > OPENER_MIN_WORDINGS ? (
                    <ActionForm
                      action={removeOpenerWordingAction}
                      submitLabel="Remove wording"
                      variant="destructive"
                      testId="opener-remove"
                      describedBy={`template-title-${template.id}`}
                      confirm={{ warning: `Remove this wording (${template.key})? It is no longer used for new openers. This cannot be undone.`, yesLabel: "Yes, remove" }}
                    >
                      <input type="hidden" name="templateId" value={template.id} />
                    </ActionForm>
                  ) : (
                    <p className="text-xs text-muted-foreground" data-testid="opener-remove-hint">
                      At least {OPENER_MIN_WORDINGS} wordings stay: add another before removing this one.
                    </p>
                  )}
                </div>
              ) : null}
              {testSend ? (
                <div className="flex flex-col gap-2 border-t pt-4">
                  <span className="text-sm font-medium">Test-send the saved template</span>
                  {template.channel === "whatsapp" && sessions.length === 0 ? (
                    <CardDescription>No active WhatsApp session yet (Settings, WhatsApp).</CardDescription>
                  ) : template.channel === "whatsapp" && recipients.length === 0 ? (
                    <CardDescription>No WhatsApp test number yet (the Owner adds them above).</CardDescription>
                  ) : (
                    <ActionForm inlineActions action={testSendTemplateAction} submitLabel="Send test" variant="secondary" testId="template-test-send" className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
                      <input type="hidden" name="templateId" value={template.id} />
                      {template.channel === "email" ? (
                        <p className="text-sm sm:col-span-2">Sends to your login e-mail address.</p>
                      ) : (
                        <>
                          <SelectField id={`test-to-${template.id}`} name="testRecipientId" label="Send to" options={recipients.map((r) => ({ value: r.id, label: `${r.label} (${r.masked})` }))} />
                          <SelectField id={`test-from-${template.id}`} name="wahaSessionId" label="Send from" options={sessions.map((s) => ({ value: s.id, label: s.label }))} />
                        </>
                      )}
                    </ActionForm>
                  )}
                  {template.recentTests.length > 0 ? (
                    <ul className="flex flex-col gap-1 text-xs" data-testid="template-tests">
                      {template.recentTests.map((t) => (
                        <li key={t.id} className="flex items-center gap-2">
                          <Badge variant={TEST_STATUS[t.status] ?? "secondary"}>{t.status}</Badge>
                          <span>{WIB.format(t.createdAt)}</span>
                          {t.error === null ? null : <span className="font-mono">{t.error}</span>}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
            </Card>
          </Fragment>
        );
      })}
    </>
  );
}
