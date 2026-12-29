// Writes one dev_export() document (packages/db/sql/dev-export.sql) into the DEVELOPMENT database, and clears a tester who wants to start
// over. Called only by dev-sync.ts, whose write connection is checked to be the development database before anything here runs.
//
// Both run withoutGuards: the triggers that protect a real contest (content lock, "only a paid player plays", append-only rows) would
// refuse a copied leaderboard and a reset. That also switches off foreign-key actions, so every dependent row is deleted by name below
// (test/dev-sync.int.test.ts checks that no foreign key is left dangling and that every guard is back afterwards).
//
// What the copy overwrites, every time production changes: programs, products, sets, prizes, legal pages, templates, the landing page and
// the leaderboard rows. What it never touches: gateway choice, adnets, numbers, SMTP, keys, limits, testers and their orders.
import { createHash, createHmac } from "node:crypto";
import type postgres from "postgres";

type Tx = postgres.TransactionSql;

/**
 * One transaction with our triggers and the foreign-key actions off. The replica role is not enough: every trigger of ours is ENABLE ALWAYS
 * (packages/db sql/triggers.sql) so that nobody gets around it that way; only the owner of the tables (this superuser login) can disable
 * them. Each is put back in the state it had, and a failure rolls the whole thing back, triggers included. Bounded lock waits: a busy
 * development app makes the sync try again later instead of queueing behind it.
 */
export async function withoutGuards<T>(sql: postgres.Sql, work: (tx: Tx) => Promise<T>): Promise<T> {
  return (await sql.begin(async (tx) => {
    await tx`SET LOCAL lock_timeout = '5s'`;
    await tx`SET LOCAL session_replication_role = replica`;
    const guards = await tx<{ tbl: string; name: string; state: string }[]>`
      SELECT t.tgrelid::regclass::text AS tbl, quote_ident(t.tgname) AS name, t.tgenabled AS state
        FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE NOT t.tgisinternal AND t.tgenabled <> 'D' AND n.nspname IN ('public', 'player_auth') ORDER BY 1, 2`;
    for (const tbl of new Set(guards.map((g) => g.tbl))) await tx.unsafe(`ALTER TABLE ${tbl} DISABLE TRIGGER USER`);
    const result = await work(tx);
    for (const g of guards) await tx.unsafe(`ALTER TABLE ${g.tbl} ENABLE ${g.state === "A" ? "ALWAYS " : g.state === "R" ? "REPLICA " : ""}TRIGGER ${g.name}`);
    return result;
  }));
}

export interface DevExport {
  readonly v: 1;
  readonly landing_pages: readonly { readonly id: string; readonly version: number }[];
  readonly players: readonly { readonly id: string; readonly masked_phone: string }[];
  readonly [section: string]: unknown;
}

export function parseDevExport(value: unknown): DevExport {
  const dump = value as Partial<DevExport> | null;
  if (typeof dump !== "object" || dump?.v !== 1 || !Array.isArray(dump.landing_pages) || !Array.isArray(dump.players)) throw new Error("the export is not a version 1 document");
  return dump as DevExport;
}

/**
 * The landing-page key of the development copy: unguessable, and a new one with every new shared password, because the key is what lets a
 * browser use the development checkout API (which is not behind the password itself, apps/public lib/dev-gate.ts).
 */
export const devLpKey = (secret: Uint8Array, passwordVersion: string, landingPageId: string): string =>
  `lp_${createHmac("sha256", secret).update(`ebooktrivia/dev-lp/v1|${passwordVersion}|${landingPageId}`).digest("hex").slice(0, 40)}`;

/** Questions shown instead of the real ones. The first option is the correct one here; the app shuffles the options for every player. */
const SAMPLES = [
  ["Contoh soal: hewan apa yang menghasilkan madu?", ["Lebah", "Semut", "Kupu-kupu", "Belalang"]],
  ["Contoh soal: berapa hasil dari 7 x 8?", ["56", "54", "48", "64"]],
  ["Contoh soal: planet yang paling dekat dengan Matahari adalah?", ["Merkurius", "Venus", "Bumi", "Mars"]],
  ["Contoh soal: warna campuran biru dan kuning adalah?", ["Hijau", "Ungu", "Oranye", "Cokelat"]],
  ["Contoh soal: hewan yang dikenal sebagai raja hutan adalah?", ["Singa", "Gajah", "Zebra", "Rusa"]],
  ["Contoh soal: berapa jumlah hari dalam satu minggu?", ["7", "5", "6", "8"]],
  ["Contoh soal: air membeku pada suhu berapa derajat Celsius?", ["0", "10", "50", "100"]],
] as const;

/**
 * A number for a copied leaderboard row that shows exactly the masked form production shows ("0812-3456-****"). The last four digits are
 * made up: production never sends them. Nothing is ever sent to it (enforceMessagingLimits).
 * shortcut: a tester whose real number equals a made-up one shares that row; 1 in 10,000 per tester with the same first digits, and only
 * the development leaderboard is affected.
 */
export function ghostPhone(masked: string, id: string, taken: ReadonlySet<string>): string | null {
  const digits = masked.replace(/[^0-9]/g, "");
  if (digits.length < 3 || !masked.endsWith("****")) return null;
  const base = digits.startsWith("0") ? `+62${digits.slice(1)}` : `+${digits}`;
  const start = createHash("sha256").update(id).digest().readUInt32BE(0) % 10_000;
  for (let i = 0; i < 10_000; i++) {
    const phone = base + String((start + i) % 10_000).padStart(4, "0");
    if (!taken.has(phone)) return phone;
  }
  return null;
}

/** New people the development copy may write to, per WhatsApp number and day. The numbers are production's (Owner decision 2026-12-29). */
export const DEV_NEW_CONTACT_CAP = 5;

/**
 * The development copy shares production's WhatsApp numbers. Three rules keep that harmless, as data the normal sending code already obeys,
 * so that code has no development branch:
 *   1. each number's daily budget of new contacts is at most DEV_NEW_CONTACT_CAP, whatever the console saved;
 *   2. the made-up number of a copied leaderboard row counts as "not on WhatsApp" for good (the pool then sends nothing), so typing one on
 *      the login page can never message a real person who happens to own it;
 *   3. both apps get every message written to those numbers: one whose sender never bought HERE is a real buyer's or a stranger's, and is
 *      deleted once the worker is done with it (it answers nobody without an order), or after ten minutes in any case.
 * An answered message stays for an hour: it is what holds the replies to one person down to one an hour (delivery/inbound.ts).
 * Run every few seconds (dev-sync.ts). Returns how many messages it deleted.
 */
export async function enforceMessagingLimits(db: postgres.Sql | Tx): Promise<number> {
  await db`UPDATE public.waha_sessions SET new_contact_cap = ${DEV_NEW_CONTACT_CAP} WHERE new_contact_cap > ${DEV_NEW_CONTACT_CAP}`;
  await db`
    INSERT INTO public.wa_contacts (phone, number_exists, checked_at)
    SELECT p.phone, false, '2100-01-01' FROM public.players p WHERE p.phone IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.player_id = p.id)
       -- Only what is missing: this runs every few seconds, and ON CONFLICT locks every row it meets.
       AND NOT EXISTS (SELECT 1 FROM public.wa_contacts c WHERE c.phone = p.phone AND NOT c.number_exists AND c.checked_at = '2100-01-01')
    ON CONFLICT (phone) DO UPDATE SET number_exists = false, chat_id = NULL, lid = NULL, lid_checked_at = NULL, checked_at = excluded.checked_at
      WHERE wa_contacts.number_exists OR wa_contacts.checked_at <> excluded.checked_at`;
  const gone = await db`
    WITH stranger AS (
      DELETE FROM public.waha_inbound i
       WHERE (i.processed_at IS NOT NULL OR i.received_at < now() - interval '10 minutes')
         AND (i.replied_at IS NULL OR i.replied_at < now() - interval '1 hour')
         AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE i.from_jid = substr(o.buyer_phone, 2) || '@c.us')
         AND NOT EXISTS (SELECT 1 FROM public.wa_contacts c JOIN public.orders o ON o.buyer_phone = c.phone WHERE c.lid = i.from_jid)
      RETURNING i.id)
    DELETE FROM public.outbox WHERE dedupe_key IN (SELECT 'waha.inbound:' || id::text FROM stranger)`;
  return gone.count;
}

/** Deletes the attempts `where` selects, with everything under them. */
async function deleteAttempts(tx: Tx, attemptIds: readonly string[]): Promise<void> {
  if (attemptIds.length === 0) return;
  const answers = tx`SELECT id FROM public.attempt_questions WHERE attempt_id = ANY (${[...attemptIds]}::uuid[])`;
  await tx`DELETE FROM public.answer_reveals WHERE answer_id IN (${answers})`;
  await tx`DELETE FROM public.deadline_extensions WHERE attempt_question_id IN (${answers})`;
  await tx`DELETE FROM public.attempt_questions WHERE attempt_id = ANY (${[...attemptIds]}::uuid[])`;
  await tx`DELETE FROM public.set_attempts WHERE id = ANY (${[...attemptIds]}::uuid[])`;
}

const ids = (rows: readonly { id: string }[]): string[] => rows.map((r) => r.id);

export interface ImportOptions {
  /** The key the first landing page of the copy gets (devLpKey), by production id. */
  readonly lpKey: (landingPageId: string) => string;
  /** The one landing host of the development copy. */
  readonly lpHost: string;
}

export async function importDevExport(sql: postgres.Sql, dump: DevExport, options: ImportOptions): Promise<void> {
  await withoutGuards(sql, async (tx) => {
    const doc = tx`${JSON.stringify(dump)}::text::jsonb`;
    // Whatever the development console made in the place of a copied row (same slug, same version, same position) makes way for it, or one
    // console edit would stop every later import.
    await tx`
      UPDATE public.programs p SET slug = p.slug || '-dev-' || left(p.id::text, 8)
       WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(${doc} -> 'programs') r WHERE r ->> 'slug' = p.slug AND (r ->> 'id')::uuid <> p.id)`;

    await tx`
      INSERT INTO public.uploads (id, kind, storage_path, content_type, size_bytes, sha256)
      SELECT id, kind, storage_path, content_type, size_bytes, decode(sha256, 'hex')
        FROM jsonb_to_recordset(${doc} -> 'uploads') AS r(id uuid, kind text, storage_path text, content_type text, size_bytes bigint, sha256 text)
      ON CONFLICT (id) DO UPDATE SET storage_path = excluded.storage_path, content_type = excluded.content_type, size_bytes = excluded.size_bytes, sha256 = excluded.sha256`;
    await tx`
      INSERT INTO public.products (id, title, price_idr, pdf_upload_id, active)
      SELECT id, title, price_idr, pdf_upload_id, active
        FROM jsonb_to_recordset(${doc} -> 'products') AS r(id uuid, title text, price_idr bigint, pdf_upload_id uuid, active boolean)
      ON CONFLICT (id) DO UPDATE SET title = excluded.title, price_idr = excluded.price_idr, pdf_upload_id = excluded.pdf_upload_id, active = excluded.active, updated_at = now()`;
    await tx`
      INSERT INTO public.programs (id, product_id, slug, name, status, sales_start_at, sales_end_at, grace_days, default_points, default_timer_seconds, leaderboard_top_n, banner_upload_id)
      SELECT id, product_id, slug, name, 'published', sales_start_at, sales_end_at, grace_days, default_points, default_timer_seconds, leaderboard_top_n, banner_upload_id
        FROM jsonb_to_recordset(${doc} -> 'programs') AS r(id uuid, product_id uuid, slug text, name text, sales_start_at timestamptz, sales_end_at timestamptz, grace_days integer,
             default_points integer, default_timer_seconds integer, leaderboard_top_n integer, banner_upload_id uuid)
      ON CONFLICT (id) DO UPDATE SET product_id = excluded.product_id, slug = excluded.slug, name = excluded.name, sales_start_at = excluded.sales_start_at, sales_end_at = excluded.sales_end_at,
             grace_days = excluded.grace_days, default_points = excluded.default_points, default_timer_seconds = excluded.default_timer_seconds,
             leaderboard_top_n = excluded.leaderboard_top_n, banner_upload_id = excluded.banner_upload_id, updated_at = now()`;
    const programIds = tx`SELECT (p ->> 'id')::uuid FROM jsonb_array_elements(${doc} -> 'programs') p`;

    // Sets: parked first, so two sets that swapped places never meet on (program_id, position).
    await tx`UPDATE public.trivia_sets SET position = position + 1000000 WHERE program_id IN (${programIds})`;
    await tx`
      INSERT INTO public.trivia_sets (id, program_id, position, title, thumbnail_upload_id)
      SELECT id, program_id, position, title, thumbnail_upload_id
        FROM jsonb_to_recordset(${doc} -> 'sets') AS r(id uuid, program_id uuid, position integer, title text, thumbnail_upload_id uuid)
      ON CONFLICT (id) DO UPDATE SET program_id = excluded.program_id, position = excluded.position, title = excluded.title, thumbnail_upload_id = excluded.thumbnail_upload_id, updated_at = now()`;
    const goneSets = ids(await tx<{ id: string }[]>`SELECT id FROM public.trivia_sets WHERE program_id IN (${programIds}) AND position > 1000000`);

    // A question that production no longer has, or that someone changed in the development console (moved, replaced, other options), goes
    // first: its place in the set is needed. The ids are made of the place, so an untouched one is recognised and keeps its answers.
    const goneQuestions = ids(await tx<{ id: string }[]>`
      SELECT q.id FROM public.questions q JOIN public.trivia_sets s ON s.id = q.set_id
       WHERE s.program_id IN (${programIds})
         AND (q.id <> md5('ebooktrivia/dev-question|' || q.set_id || '|' || q.position)::uuid
              OR EXISTS (SELECT 1 FROM public.question_options o WHERE o.question_id = q.id
                          AND (o.is_correct <> (o.position = 1) OR o.id <> md5('ebooktrivia/dev-option|' || q.set_id || '|' || q.position || '|' || o.position)::uuid))
              OR NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(${doc} -> 'questions') AS r(set_id uuid, position integer) WHERE r.set_id = q.set_id AND r.position = q.position))`);
    await deleteAttempts(tx, ids(await tx<{ id: string }[]>`
      SELECT a.id FROM public.set_attempts a WHERE a.set_id = ANY (${goneSets}::uuid[])
          OR EXISTS (SELECT 1 FROM public.attempt_questions q WHERE q.attempt_id = a.id AND q.question_id = ANY (${goneQuestions}::uuid[]))`));
    await tx`DELETE FROM public.question_options WHERE question_id = ANY (${goneQuestions}::uuid[])`;
    await tx`DELETE FROM public.questions WHERE id = ANY (${goneQuestions}::uuid[])`;
    await tx`DELETE FROM public.trivia_sets WHERE id = ANY (${goneSets}::uuid[])`;

    // Sample questions, one per real one, with its points and timer (the copied scores are made of them). Fixed ids, so a repeat changes nothing.
    const samples = JSON.stringify(SAMPLES.map(([prompt, options]) => ({ prompt, options })));
    await tx`
      INSERT INTO public.questions (id, set_id, position, prompt, points, timer_seconds)
      SELECT md5('ebooktrivia/dev-question|' || set_id || '|' || position)::uuid, set_id, position,
             ${samples}::text::jsonb -> ((position - 1) % ${SAMPLES.length}::integer) ->> 'prompt', points, timer_seconds
        FROM jsonb_to_recordset(${doc} -> 'questions') AS r(set_id uuid, position integer, points integer, timer_seconds integer)
      ON CONFLICT (id) DO UPDATE SET prompt = excluded.prompt, points = excluded.points, timer_seconds = excluded.timer_seconds, updated_at = now()`;
    await tx`
      INSERT INTO public.question_options (id, question_id, position, label, is_correct)
      SELECT md5('ebooktrivia/dev-option|' || r.set_id || '|' || r.position || '|' || o.n)::uuid, md5('ebooktrivia/dev-question|' || r.set_id || '|' || r.position)::uuid,
             o.n, o.label, o.n = 1
        FROM jsonb_to_recordset(${doc} -> 'questions') AS r(set_id uuid, position integer)
       CROSS JOIN LATERAL jsonb_array_elements_text(${samples}::text::jsonb -> ((r.position - 1) % ${SAMPLES.length}::integer) -> 'options') WITH ORDINALITY AS o(label, n)
      ON CONFLICT (id) DO UPDATE SET label = excluded.label`;

    await tx`
      INSERT INTO public.prize_tiers (id, program_id, rank_from, rank_to, name, description, image_upload_id, value_idr)
      SELECT id, program_id, rank_from, rank_to, name, description, image_upload_id, value_idr
        FROM jsonb_to_recordset(${doc} -> 'prize_tiers') AS r(id uuid, program_id uuid, rank_from integer, rank_to integer, name text, description text, image_upload_id uuid, value_idr bigint)
      ON CONFLICT (id) DO UPDATE SET rank_from = excluded.rank_from, rank_to = excluded.rank_to, name = excluded.name, description = excluded.description,
             image_upload_id = excluded.image_upload_id, value_idr = excluded.value_idr, updated_at = now()`;
    await tx`
      DELETE FROM public.prize_tiers t WHERE t.program_id IN (${programIds}) AND NOT EXISTS (SELECT 1 FROM public.winners w WHERE w.prize_tier_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${doc} -> 'prize_tiers') r WHERE (r ->> 'id')::uuid = t.id)`;
    const ownPages = tx`
      SELECT g.id FROM public.legal_pages g WHERE g.program_id IN (${programIds}) AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${doc} -> 'legal_pages') r WHERE (r ->> 'id')::uuid = g.id)`;
    await tx`DELETE FROM public.consents WHERE legal_page_id IN (${ownPages})`;
    await tx`DELETE FROM public.legal_pages WHERE id IN (${ownPages})`;
    await tx`
      INSERT INTO public.legal_pages (id, program_id, kind, version, title, body, published_at)
      SELECT id, program_id, kind, version, title, body, published_at
        FROM jsonb_to_recordset(${doc} -> 'legal_pages') AS r(id uuid, program_id uuid, kind text, version integer, title text, body text, published_at timestamptz)
      ON CONFLICT (id) DO UPDATE SET title = excluded.title, body = excluded.body, published_at = excluded.published_at`;
    await tx`
      INSERT INTO public.message_templates (key, channel, locale, subject, body)
      SELECT key, channel, locale, subject, body FROM jsonb_to_recordset(${doc} -> 'templates') AS r(key text, channel text, locale text, subject text, body text)
      ON CONFLICT (key, channel, locale) DO UPDATE SET subject = excluded.subject, body = excluded.body, updated_at = now()`;
    await tx`
      DELETE FROM public.message_templates m WHERE NOT EXISTS (
        SELECT 1 FROM jsonb_to_recordset(${doc} -> 'templates') AS r(key text, channel text, locale text) WHERE r.key = m.key AND r.channel = m.channel AND r.locale = m.locale)`;
    await tx`
      INSERT INTO public.cs_contact (id, whatsapp, email, hours)
      SELECT 1, whatsapp, email, hours FROM jsonb_to_record(coalesce(nullif(${doc} -> 'cs_contact', 'null'), '{}')) AS r(whatsapp text, email text, hours text)
      ON CONFLICT (id) DO UPDATE SET whatsapp = excluded.whatsapp, email = excluded.email, hours = excluded.hours`;
    await tx`
      INSERT INTO public.app_settings (key, value) SELECT 'order_page.paid_wording', ${doc} -> 'paid_wording' WHERE jsonb_typeof(${doc} -> 'paid_wording') = 'object'
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`;

    await importLandingPages(tx, dump, doc, options);
    await importPlayers(tx, dump, doc);
  });
}

/** The live pages under keys of our own, never with a pixel: a test sale must not reach the ad accounts. */
async function importLandingPages(tx: Tx, dump: DevExport, doc: postgres.PendingQuery<postgres.Row[]>, options: ImportOptions): Promise<void> {
  const keys = JSON.stringify(Object.fromEntries(dump.landing_pages.map((lp) => [lp.id, options.lpKey(lp.id)])));
  await tx`
    INSERT INTO public.landing_pages (id, lp_key, name, program_id, hosting, pixels, active)
    SELECT id, ${keys}::text::jsonb ->> id::text, name, program_id, 'external', '{}', true
      FROM jsonb_to_recordset(${doc} -> 'landing_pages') AS r(id uuid, name text, program_id uuid)
    ON CONFLICT (id) DO UPDATE SET lp_key = excluded.lp_key, name = excluded.name, program_id = excluded.program_id, pixels = '{}', active = true, updated_at = now()`;
  await tx`UPDATE public.landing_pages SET active = false WHERE id <> ALL (${dump.landing_pages.map((lp) => lp.id)}::uuid[])`;
  // shortcut: one landing host, so only the oldest hosted page is shown; add a host per page when production has more than one to demonstrate.
  await tx`DELETE FROM public.lp_domains`;
  const first = dump.landing_pages[0];
  if (first !== undefined) await tx`INSERT INTO public.lp_domains (landing_page_id, host) VALUES (${first.id}, ${options.lpHost})`;
}

/** The leaderboard: one player row per live player, already masked. A player row without any order is a copied one; testers always have one. */
async function importPlayers(tx: Tx, dump: DevExport, doc: postgres.PendingQuery<postgres.Row[]>): Promise<void> {
  const rows = await tx<{ id: string; phone: string | null }[]>`SELECT id, phone FROM public.players`;
  const current = new Map(rows.map((r) => [r.id, r.phone]));
  const taken = new Set(rows.flatMap((r) => (r.phone === null ? [] : [r.phone])));
  const phones: Record<string, string | null> = {};
  for (const player of dump.players) {
    if (player.id in phones) continue;
    const kept = current.get(player.id);
    const prefix = ghostPhone(player.masked_phone, player.id, new Set())?.slice(0, -4);
    const phone = kept != null && kept.slice(0, -4) === prefix ? kept : ghostPhone(player.masked_phone, player.id, taken);
    if (phone !== null) taken.add(phone);
    phones[player.id] = phone;
  }
  const players = tx`jsonb_to_recordset(${doc} -> 'players') AS r(id uuid, program_id uuid, masked_name text, first_paid_at timestamptz, score integer, total_ms bigint, sets_completed integer, finished_at timestamptz)`;
  const map = tx`${JSON.stringify(phones)}::text::jsonb`;
  await tx`
    INSERT INTO public.players (id, phone, name, anonymized_at)
    SELECT DISTINCT ON (r.id) r.id, ${map} ->> r.id::text, CASE WHEN ${map} ->> r.id::text IS NULL THEN '' ELSE r.masked_name END, CASE WHEN ${map} ->> r.id::text IS NULL THEN now() END
      FROM ${players} ORDER BY r.id
    ON CONFLICT (id) DO UPDATE SET phone = excluded.phone, name = excluded.name, anonymized_at = excluded.anonymized_at`;
  await tx`
    INSERT INTO public.player_programs (player_id, program_id, first_paid_at, eligible)
    SELECT r.id, r.program_id, coalesce(r.first_paid_at, now()), true FROM ${players}
    ON CONFLICT (player_id, program_id) DO UPDATE SET first_paid_at = excluded.first_paid_at, eligible = true`;
  await tx`
    INSERT INTO public.player_program_stats (player_id, program_id, score, total_ms, sets_completed, finished_at)
    SELECT r.id, r.program_id, r.score, r.total_ms, r.sets_completed, r.finished_at FROM ${players} WHERE r.score IS NOT NULL
    ON CONFLICT (player_id, program_id) DO UPDATE SET score = excluded.score, total_ms = excluded.total_ms, sets_completed = excluded.sets_completed, finished_at = excluded.finished_at, updated_at = now()`;
  // Gone from production (a refund, an erasure): gone here.
  const gone = ids(await tx<{ id: string }[]>`
    SELECT p.id FROM public.players p WHERE NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.player_id = p.id) AND p.id <> ALL (${dump.players.map((p) => p.id)}::uuid[])`);
  await deletePlayers(tx, gone);
  await enforceMessagingLimits(tx);
}

async function deletePlayers(tx: Tx, playerIds: readonly string[]): Promise<void> {
  if (playerIds.length === 0) return;
  const list = [...playerIds];
  await deleteAttempts(tx, ids(await tx<{ id: string }[]>`SELECT id FROM public.set_attempts WHERE player_id = ANY (${list}::uuid[])`));
  await tx`DELETE FROM public.fulfillments WHERE winner_id IN (SELECT id FROM public.winners WHERE player_id = ANY (${list}::uuid[]))`;
  await tx`UPDATE public.winners SET replaces_winner_id = NULL WHERE replaces_winner_id IN (SELECT id FROM public.winners WHERE player_id = ANY (${list}::uuid[]))`;
  await tx`DELETE FROM public.winners WHERE player_id = ANY (${list}::uuid[])`;
  await tx`DELETE FROM public.player_program_stats WHERE player_id = ANY (${list}::uuid[])`;
  await tx`DELETE FROM public.player_programs WHERE player_id = ANY (${list}::uuid[])`;
  await tx`DELETE FROM public.magic_links WHERE player_id = ANY (${list}::uuid[])`;
  await tx`DELETE FROM public.deletion_requests WHERE player_id = ANY (${list}::uuid[])`;
  const users = tx`SELECT auth_user_id FROM public.players WHERE id = ANY (${list}::uuid[]) AND auth_user_id IS NOT NULL`;
  await tx`DELETE FROM player_auth.session_state WHERE session_id IN (SELECT id FROM player_auth.session WHERE "userId" IN (${users}))`;
  await tx`DELETE FROM player_auth.session WHERE "userId" IN (${users})`;
  await tx`DELETE FROM player_auth.account WHERE "userId" IN (${users})`;
  await tx`DELETE FROM player_auth."user" WHERE id IN (${users})`;
  await tx`DELETE FROM public.players WHERE id = ANY (${list}::uuid[])`;
}

/**
 * Everything one tester did, so the same number can buy and play from the start. The WhatsApp send ledger stays (without the link to the
 * order): the daily limit of the shared numbers must not be refilled by a reset. Returns how many orders went.
 */
export async function resetTester(sql: postgres.Sql, phone: string): Promise<number> {
  return withoutGuards(sql, async (tx) => {
    const orders = await tx<{ id: string; player_id: string | null; visit_id: string | null }[]>`SELECT id, player_id, visit_id FROM public.orders WHERE buyer_phone = ${phone} FOR UPDATE`;
    // Only a number that bought here is a tester; a copied leaderboard row is never touched.
    if (orders.length === 0) return 0;
    const list = ids(orders);
    const deliveries = tx`SELECT id FROM public.deliveries WHERE order_id = ANY (${list}::uuid[])`;
    await tx`UPDATE public.waha_sends SET delivery_id = NULL WHERE delivery_id IN (${deliveries})`;
    await tx`DELETE FROM public.delivery_openers WHERE delivery_id IN (${deliveries})`;
    await tx`DELETE FROM public.deliveries WHERE order_id = ANY (${list}::uuid[])`;
    await tx`DELETE FROM public.conversion_attempts WHERE conversion_event_id IN (SELECT id FROM public.conversion_events WHERE order_id = ANY (${list}::uuid[]))`;
    await tx`DELETE FROM public.conversion_events WHERE order_id = ANY (${list}::uuid[])`;
    await tx`DELETE FROM public.payment_reconciliation_findings WHERE order_id = ANY (${list}::uuid[])`;
    await tx`DELETE FROM public.payment_notifications WHERE midtrans_order_id IN (SELECT midtrans_order_id FROM public.midtrans_attempts WHERE order_id = ANY (${list}::uuid[]))`;
    await tx`DELETE FROM public.payments WHERE order_id = ANY (${list}::uuid[])`;
    await tx`DELETE FROM public.midtrans_attempts WHERE order_id = ANY (${list}::uuid[])`;
    await tx`DELETE FROM public.order_owner_decisions WHERE order_id = ANY (${list}::uuid[])`;
    await tx`DELETE FROM public.consents WHERE order_id = ANY (${list}::uuid[])`;
    await tx`DELETE FROM public.orders WHERE id = ANY (${list}::uuid[])`;
    await tx`DELETE FROM public.visits WHERE id = ANY (${orders.flatMap((o) => (o.visit_id === null ? [] : [o.visit_id]))}::uuid[]) AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.visit_id = visits.id)`;
    await tx`DELETE FROM public.player_otps WHERE phone = ${phone}`;
    await deletePlayers(tx, [...new Set(orders.flatMap((o) => (o.player_id === null ? [] : [o.player_id])))]);
    return orders.length;
  });
}
