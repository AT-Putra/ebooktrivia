// The development copy's own page (EBT_APP_MODE=development; 404 and refused in production): the one shared password its visitors enter
// (core dev-access.ts; saving it signs everyone out) and the testers who bought there, each with a reset. A reset is only a request
// written here: this app may not delete orders, so apps/worker dev-sync.ts, which exists in the development copy alone, does it.
import { type AppMode, createDevAccess, DEV_ACCESS_SETTING, DEV_PASSWORD_MAX, DEV_PASSWORD_MIN, DEV_RESET_SETTING, parseDevAccess } from "@ebooktrivia/core";
import { withAudit } from "../audit.ts";
import type { Sql } from "../db.ts";
import { formValue, InvalidInput } from "./fields.ts";

function developmentOnly(mode: AppMode): void {
  if (mode !== "development") throw new InvalidInput("This exists in development mode only.");
}

export async function devPasswordSetAt(sql: Sql): Promise<Date | null> {
  const [row] = await sql<{ value: unknown; updated_at: Date }[]>`SELECT value, updated_at FROM public.app_settings WHERE key = ${DEV_ACCESS_SETTING}`;
  return row === undefined || parseDevAccess(row.value) === null ? null : row.updated_at;
}

export async function saveDevPassword(sql: Sql, mode: AppMode, adminUserId: string, form: FormData): Promise<void> {
  developmentOnly(mode);
  const password = formValue(form, "password");
  if (password.length < DEV_PASSWORD_MIN || password.length > DEV_PASSWORD_MAX) throw new InvalidInput(`The password has ${String(DEV_PASSWORD_MIN)} to ${String(DEV_PASSWORD_MAX)} characters.`);
  const record = createDevAccess(password);
  await withAudit(sql, async (tx, audit) => {
    const [before] = await tx<{ value: unknown }[]>`SELECT value FROM public.app_settings WHERE key = ${DEV_ACCESS_SETTING} FOR UPDATE`;
    await tx`
      INSERT INTO public.app_settings (key, value, updated_by_admin_user_id, updated_at) VALUES (${DEV_ACCESS_SETTING}, ${tx.json({ ...record })}, ${adminUserId}, clock_timestamp())
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by_admin_user_id = EXCLUDED.updated_by_admin_user_id, updated_at = EXCLUDED.updated_at`;
    audit({
      action: "app_setting.update",
      entityType: "app_setting",
      entityId: DEV_ACCESS_SETTING,
      fields: { password: "secret" },
      before: { password: parseDevAccess(before?.value)?.version ?? null },
      after: { password: record.version },
    });
  });
}

export interface Tester {
  readonly phone: string;
  readonly name: string;
  readonly orders: number;
  readonly paid: number;
  readonly setsPlayed: number;
  readonly lastOrderAt: Date;
  /** A reset was asked for and the sync has not done it yet (a few seconds). */
  readonly resetting: boolean;
}

export async function listTesters(sql: Sql): Promise<Tester[]> {
  const rows = await sql<{ phone: string; name: string; orders: number; paid: number; sets_played: number; last_order_at: Date; resetting: boolean }[]>`
    SELECT o.buyer_phone AS phone, (array_agg(o.buyer_name ORDER BY o.created_at DESC))[1] AS name, count(*)::integer AS orders,
           count(*) FILTER (WHERE o.status = 'paid')::integer AS paid,
           (SELECT count(*)::integer FROM public.set_attempts a JOIN public.players p ON p.id = a.player_id WHERE p.phone = o.buyer_phone) AS sets_played,
           max(o.created_at) AS last_order_at,
           coalesce((SELECT s.value ? o.buyer_phone FROM public.app_settings s WHERE s.key = ${DEV_RESET_SETTING}), false) AS resetting
      FROM public.orders o WHERE o.buyer_phone IS NOT NULL
     GROUP BY o.buyer_phone ORDER BY max(o.created_at) DESC LIMIT 200`;
  return rows.map((r) => ({ phone: r.phone, name: r.name, orders: r.orders, paid: r.paid, setsPlayed: r.sets_played, lastOrderAt: r.last_order_at, resetting: r.resetting }));
}

export async function requestTesterReset(sql: Sql, mode: AppMode, adminUserId: string, form: FormData): Promise<void> {
  developmentOnly(mode);
  const phone = formValue(form, "phone");
  await withAudit(sql, async (tx, audit) => {
    const known = await tx`SELECT 1 FROM public.orders WHERE buyer_phone = ${phone} LIMIT 1`;
    if (known.length === 0) throw new InvalidInput("This tester has no data any more. Reload the page.");
    await tx`
      INSERT INTO public.app_settings (key, value, updated_by_admin_user_id, updated_at) VALUES (${DEV_RESET_SETTING}, jsonb_build_array(${phone}::text), ${adminUserId}, clock_timestamp())
      ON CONFLICT (key) DO UPDATE SET value = (app_settings.value - ${phone}::text) || jsonb_build_array(${phone}::text), updated_by_admin_user_id = EXCLUDED.updated_by_admin_user_id, updated_at = EXCLUDED.updated_at`;
    audit({ action: "dev_tester.reset", entityType: "app_setting", entityId: DEV_RESET_SETTING, fields: { phone: "pii" }, before: { phone }, after: { phone: null } });
  });
}
