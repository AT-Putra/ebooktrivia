// The development copy's sync (dev-sync.ts, dev-import.ts): the suite's database plays production, a second one the development database.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDevAccess, DEV_ACCESS_SETTING, DEV_RESET_SETTING } from "@ebooktrivia/core";
import { PG_CONNECTION_OPTIONS } from "@ebooktrivia/db/connection";
import { runMigrations } from "@ebooktrivia/db/migrate";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DEV_NEW_CONTACT_CAP, enforceMessagingLimits, ghostPhone, resetTester, withoutGuards } from "../src/dev-import.ts";
import { assertDevelopmentTarget, createDevSync, type DevSyncConfig, loadDevSyncConfig, publishLanding } from "../src/dev-sync.ts";
import { createLogger } from "../src/log.ts";
import { createCatalog, first, sql as production, suffix } from "./support/db.ts";
import { resolveContact } from "../src/delivery/contacts.ts";
import { createDeliveryShop, createSession, paidOrder, retireDeliveries, retireSessions, storeInbound } from "./support/delivery.ts";

const DOMAIN = "trivia.dev.example.test";
const name = `ebt_dev_${randomBytes(6).toString("hex")}`;
const log = createLogger({ level: "silent", role: "dev-sync" });
let dev: postgres.Sql;
let config: DevSyncConfig;
let dir: string;

beforeAll(async () => {
  await production.unsafe(`CREATE DATABASE ${name}`);
  const url = new URL(inject("dbUrl"));
  url.pathname = `/${name}`;
  await runMigrations(url.toString());
  dev = postgres(url.toString(), { ...PG_CONNECTION_OPTIONS, max: 4, onnotice: () => undefined });
  await dev`INSERT INTO app_settings (key, value) VALUES ('deployment.environment', '"development"'), (${DEV_ACCESS_SETTING}, ${dev.json({ ...createDevAccess("shared password one") })})`;
  dir = await mkdtemp(join(tmpdir(), "ebt-dev-sync-"));
  config = { logLevel: "silent", sourceUrl: "", targetUrl: "", key: randomBytes(32), domain: DOMAIN, lpSource: join(dir, "lp"), lpTarget: join(dir, "lp-dev"), importIntervalMs: 60_000, resetIntervalMs: 3000 };
});
afterAll(async () => {
  // This suite's database plays production here, and the other test files use it too.
  await retireDeliveries();
  await retireSessions();
  await dev.end({ timeout: 5 });
  await production.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await rm(dir, { recursive: true, force: true });
});

/** One digest per table of a database: any insert, update or delete anywhere changes it. */
async function fingerprint(db: postgres.Sql): Promise<Record<string, string>> {
  const tables = await db<{ t: string }[]>`SELECT quote_ident(schemaname) || '.' || quote_ident(tablename) AS t FROM pg_tables WHERE schemaname IN ('public', 'player_auth', 'admin_auth') ORDER BY 1`;
  const out: Record<string, string> = {};
  for (const { t } of tables) out[t] = first(await db.unsafe<{ d: string }[]>(`SELECT count(*) || ':' || coalesce(md5(string_agg(x::text, '|' ORDER BY x::text)), '') AS d FROM ${t} x`)).d;
  return out;
}

/** Every foreign-key value of the database that points at no row. */
async function dangling(db: postgres.Sql): Promise<string[]> {
  const keys = await db<{ child: string; parent: string; a: string; b: string }[]>`
    SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent, quote_ident(x.attname) AS a, quote_ident(y.attname) AS b
      FROM pg_constraint c JOIN pg_attribute x ON x.attrelid = c.conrelid AND x.attnum = c.conkey[1] JOIN pg_attribute y ON y.attrelid = c.confrelid AND y.attnum = c.confkey[1]
     WHERE c.contype = 'f' AND cardinality(c.conkey) = 1`;
  expect(keys.length).toBeGreaterThan(40);
  const found: string[] = [];
  for (const k of keys) {
    const [row] = await db.unsafe<{ n: number }[]>(`SELECT count(*)::integer AS n FROM ${k.child} c WHERE c.${k.a} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM ${k.parent} p WHERE p.${k.b} = c.${k.a})`);
    if ((row?.n ?? 0) > 0) found.push(`${k.child}.${k.a}`);
  }
  return found;
}

/** Every trigger and whether it fires, to see that none stays switched off. */
const guards = (db: postgres.Sql) => db`SELECT tgrelid::regclass::text AS tbl, tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`;

const board = (db: postgres.Sql, programId: string) => db`SELECT rank, masked_name, masked_phone, score, total_ms, sets_completed, finished FROM public.play_leaderboard(${programId}, 100)`;

async function player(programId: string, fullName: string, phone: string, score: number | null, paidAt: Date): Promise<string> {
  const { id } = first(await production<{ id: string }[]>`INSERT INTO players (phone, name) VALUES (${phone}, ${fullName}) RETURNING id`);
  await production`INSERT INTO player_programs (player_id, program_id, first_paid_at, eligible) VALUES (${id}, ${programId}, ${paidAt}, true)`;
  if (score !== null) {
    await withoutGuards(production, async (tx) => {
      await tx`INSERT INTO player_program_stats (player_id, program_id, score, total_ms, sets_completed) VALUES (${id}, ${programId}, ${score}, ${90_000 - score}, 1)`;
    });
  }
  return id;
}

/** Production: one program with two sets of real questions, three ranked players, and a live hosted page. */
async function liveProgram() {
  const catalog = await createCatalog();
  const real = `SOAL-ASLI-${suffix()}`;
  for (const position of [1, 2]) {
    const set = first(await production<{ id: string }[]>`INSERT INTO trivia_sets (program_id, position, title) VALUES (${catalog.programId}, ${position}, ${`Set ${String(position)}`}) RETURNING id`);
    for (const q of [1, 2, 3]) {
      const question = first(await production<{ id: string }[]>`INSERT INTO questions (set_id, position, prompt, points, timer_seconds) VALUES (${set.id}, ${q}, ${real}, ${q * 10}, 25) RETURNING id`);
      await production`INSERT INTO question_options (question_id, position, label, is_correct) VALUES (${question.id}, 1, ${real}, false), (${question.id}, 2, 'b', true)`;
    }
  }
  const upload = first(await production<{ id: string }[]>`INSERT INTO uploads (kind, storage_path, content_type, size_bytes, sha256) VALUES ('lp_zip', ${`lp-zips/${randomUUID()}.zip`}, 'application/zip', 1, ${randomBytes(32)}) RETURNING id`);
  const version = first(await production<{ id: string }[]>`INSERT INTO lp_versions (landing_page_id, version, upload_id, file_count, uncompressed_bytes) VALUES (${catalog.landingPageId}, 1, ${upload.id}, 1, 1) RETURNING id`);
  await production`UPDATE landing_pages SET hosting = 'zip', current_version_id = ${version.id}, pixels = ${production.json({ meta: "1234567890123" })} WHERE id = ${catalog.landingPageId}`;
  const digits = String(randomBytes(4).readUInt32BE(0) % 10_000).padStart(4, "0");
  await player(catalog.programId, "Siti Rahmawati", `+62812${digits}1111`, 60, new Date("2026-12-08T01:00:00Z"));
  await player(catalog.programId, "Budi", `+62812${digits}2222`, 60, new Date("2026-12-07T01:00:00Z"));
  await player(catalog.programId, "Agus Salim Putra", `+62813${digits}3333`, null, new Date("2026-12-09T01:00:00Z"));
  const lpKey = first(await production<{ lp_key: string }[]>`SELECT lp_key FROM landing_pages WHERE id = ${catalog.landingPageId}`).lp_key;
  const files = join(config.lpSource, "versions", catalog.landingPageId, "1");
  await mkdir(files, { recursive: true });
  await writeFile(join(files, "index.html"), `<html><head><script src="https://api.live.example.test/sdk/v1.js" data-lp="${lpKey}" async></script></head></html>`);
  return { ...catalog, real, lpKey };
}

describe("the development copy follows production, one way", () => {
  it("shows the same leaderboard, sets and prizes with sample questions, and changes nothing in production", async () => {
    const live = await liveProgram();
    const before = await fingerprint(production);
    const sync = createDevSync(config, production, dev, log);
    const armed = await guards(dev);
    expect(await sync.importOnce()).toBe(true);
    expect(await guards(dev)).toEqual(armed);
    expect(armed.length).toBeGreaterThan(30);

    expect(await board(dev, live.programId)).toEqual(await board(production, live.programId));
    expect(await board(dev, live.programId)).toHaveLength(3);
    const text = JSON.stringify([await dev`SELECT * FROM questions`, await dev`SELECT * FROM question_options`, await dev`SELECT * FROM players`]);
    for (const secret of [live.real, "Rahmawati", "1111", "2222", "3333"]) expect(text.includes(secret) && secret.length > 4, secret).toBe(false);
    const shape = (db: postgres.Sql) => db`SELECT s.position AS set, q.position, q.points, q.timer_seconds, (SELECT count(*)::integer FROM question_options o WHERE o.question_id = q.id AND o.is_correct) AS correct FROM questions q JOIN trivia_sets s ON s.id = q.set_id WHERE s.program_id = ${live.programId} ORDER BY 1, 2`;
    expect(await shape(dev)).toEqual(await shape(production));
    const page = first(await dev<{ lp_key: string; pixels: unknown; hosts: string[] }[]>`SELECT lp_key, pixels, ARRAY(SELECT host FROM lp_domains d WHERE d.landing_page_id = lp.id) AS hosts FROM landing_pages lp WHERE id = ${live.landingPageId}`);
    expect(page.lp_key).not.toBe(live.lpKey);
    expect([page.pixels, page.hosts]).toEqual([{}, [`landing.${DOMAIN}`]]);
    const html = await readFile(join(config.lpTarget, "current", "index.html"), "utf8");
    expect(html).toContain(`<script src="https://api.${DOMAIN}/sdk/v1.js" data-lp="${page.lp_key}" async>`);
    expect(html).not.toContain("live.example.test");

    expect(await dangling(dev)).toEqual([]);
    expect(await fingerprint(production)).toEqual(before);
  });

  it("applies only what changed, keeps what was set up in the development console, and follows a refund", async () => {
    const live = await liveProgram();
    const sync = createDevSync(config, production, dev, log);
    await sync.importOnce();
    const state = await fingerprint(dev);
    expect(await sync.importOnce()).toBe(false);
    expect(await fingerprint(dev)).toEqual(state);

    const adnet = first(await dev<{ id: string }[]>`INSERT INTO adnets (slug, name, clickid_param) VALUES (${`tes-${suffix()}`}, 'Tes', 'cid') RETURNING id`);
    await dev`INSERT INTO landing_page_adnets (landing_page_id, adnet_id) VALUES (${live.landingPageId}, ${adnet.id})`;
    // A tester has paid here: the program is locked, as a real one would be, and the next copy must still go through.
    await dev`UPDATE programs SET locked_at = now() WHERE id = ${live.programId}`;
    await expect(dev`UPDATE trivia_sets SET position = position + 50 WHERE program_id = ${live.programId}`).rejects.toThrow(/locked/);
    await production`UPDATE player_programs SET eligible = false WHERE program_id = ${live.programId} AND player_id = (SELECT player_id FROM player_program_stats WHERE program_id = ${live.programId} ORDER BY player_id LIMIT 1)`;
    await production`UPDATE trivia_sets SET position = position + 10 WHERE program_id = ${live.programId}`;
    await production`UPDATE trivia_sets SET position = 13 - position WHERE program_id = ${live.programId}`;
    expect(await sync.importOnce()).toBe(true);
    expect(await board(dev, live.programId)).toEqual(await board(production, live.programId));
    expect(await dev`SELECT 1 FROM landing_page_adnets WHERE landing_page_id = ${live.landingPageId}`).toHaveLength(1);
    expect(await dangling(dev)).toEqual([]);
  });

  it("is not stopped by what someone edits in the development console: the copied content is put back", async () => {
    const live = await liveProgram();
    const sync = createDevSync(config, production, dev, log);
    await sync.importOnce();
    const shape = (db: postgres.Sql) => db`
      SELECT s.position AS set, q.position, (SELECT count(*)::integer FROM question_options o WHERE o.question_id = q.id AND o.is_correct AND o.position = ${db === dev ? 1 : 2}) AS correct
        FROM questions q JOIN trivia_sets s ON s.id = q.set_id WHERE s.program_id = ${live.programId} ORDER BY 1, 2`;
    const [replaced, swapped, answered] = await dev<{ id: string; set_id: string }[]>`SELECT q.id, q.set_id FROM questions q JOIN trivia_sets s ON s.id = q.set_id WHERE s.program_id = ${live.programId} ORDER BY s.position, q.position`;
    if (replaced === undefined || swapped === undefined || answered === undefined) throw new Error("no questions were copied");
    // Another question in the place of the first, other options for the second, another correct answer for the third.
    await dev`DELETE FROM questions WHERE id = ${replaced.id}`;
    await dev`INSERT INTO questions (set_id, position, prompt, points, timer_seconds) VALUES (${replaced.set_id}, 1, 'edit', 10, 25)`;
    await dev`DELETE FROM question_options WHERE question_id = ${swapped.id}`;
    await dev`INSERT INTO question_options (question_id, position, label, is_correct) VALUES (${swapped.id}, 1, 'x', false), (${swapped.id}, 2, 'y', true)`;
    await dev`UPDATE question_options SET is_correct = false WHERE question_id = ${answered.id}`;
    await dev`UPDATE question_options SET is_correct = true WHERE question_id = ${answered.id} AND position = 2`;
    // A legal page of the same version, and a program of the same name, before production has them.
    const page = randomUUID();
    await dev`INSERT INTO legal_pages (program_id, kind, version, title, body) VALUES (${live.programId}, 'terms', 77, 'draft here', 'x')`;
    await production`INSERT INTO legal_pages (id, program_id, kind, version, title, body) VALUES (${page}, ${live.programId}, 'terms', 77, 'live', 'x')`;
    await production`UPDATE legal_pages SET published_at = now() WHERE id = ${page}`;
    const next = await createCatalog();
    const slug = first(await production<{ slug: string }[]>`SELECT slug FROM programs WHERE id = ${next.programId}`).slug;
    await dev`INSERT INTO programs (product_id, slug, name, sales_start_at, sales_end_at, grace_days) SELECT product_id, ${slug}, 'made here', sales_start_at, sales_end_at, grace_days FROM programs WHERE id = ${live.programId}`;

    expect(await sync.importOnce()).toBe(true);
    expect(await shape(dev)).toEqual(await shape(production));
    expect(await dev`SELECT id, title FROM legal_pages WHERE program_id = ${live.programId} AND version = 77`).toEqual([{ id: page, title: "live" }]);
    expect(await dev`SELECT id FROM programs WHERE slug = ${slug}`).toEqual([{ id: next.programId }]);
    expect(await dangling(dev)).toEqual([]);
  });

  it("gives the landing page a new key when the shared password changes, so an old one stops working", async () => {
    const live = await liveProgram();
    const sync = createDevSync(config, production, dev, log);
    await sync.importOnce();
    const key = async () => first(await dev<{ lp_key: string }[]>`SELECT lp_key FROM landing_pages WHERE id = ${live.landingPageId}`).lp_key;
    const old = await key();
    await dev`UPDATE app_settings SET value = ${dev.json({ ...createDevAccess("shared password two") })} WHERE key = ${DEV_ACCESS_SETTING}`;
    expect(await sync.importOnce()).toBe(true);
    expect(await key()).not.toBe(old);
  });
});

describe("it cannot write to production by mistake", () => {
  it("refuses a target without the development marker, and a target on production's own server", async () => {
    await expect(assertDevelopmentTarget(production, production)).rejects.toThrow(/no deployment.environment marker/);
    await expect(assertDevelopmentTarget(production, dev)).rejects.toThrow(/same PostgreSQL server/);
  });
  it("starts in development mode only", () => {
    const env = { DEV_SYNC_SOURCE_URL: "postgres://a@h/x", DEV_SYNC_TARGET_URL: "postgres://b@h/y", DEV_ACCESS_KEY: "0d1c".repeat(16), DOMAIN, DEV_SYNC_LP_SOURCE: dir, DEV_SYNC_LP_TARGET: dir };
    expect(() => loadDevSyncConfig(env)).toThrow(/EBT_APP_MODE=development/);
    expect(loadDevSyncConfig({ ...env, EBT_APP_MODE: "development" }).domain).toBe(DOMAIN);
  });
  it("never publishes a landing page that would still call production", async () => {
    const source = join(dir, "no-tag");
    const id = randomUUID();
    await mkdir(join(source, "versions", id, "1"), { recursive: true });
    await writeFile(join(source, "versions", id, "1", "index.html"), "<html><head></head></html>");
    const target = join(dir, "no-tag-out");
    await expect(publishLanding(source, target, { id, version: 1 }, DOMAIN, "lp_abcdefgh12")).rejects.toThrow(/no SDK tag/);
    // One tag redirected and one left over is not enough either.
    const tag = (host: string, key: string): string => `<script src="https://api.${host}/sdk/v1.js" ${key} async></script>`;
    await writeFile(join(source, "versions", id, "1", "index.html"), tag("live.example.test", 'data-lp="lp_12345678ab"') + tag("live.example.test", "data-lp='lp_12345678ab'"));
    await expect(publishLanding(source, target, { id, version: 1 }, DOMAIN, "lp_abcdefgh12")).rejects.toThrow(/another API/);
    await expect(readFile(join(target, "current", "index.html"))).rejects.toThrow();
  });
});

describe("resetting a tester", () => {
  it("removes everything that tester did, nothing of anyone else, and leaves no dangling row", async () => {
    const shop = await createDeliveryShop();
    const tester = await paidOrder(shop);
    const other = await paidOrder(shop);
    const orderOf = async (id: string) => first(await production<{ player_id: string; program_id: string }[]>`SELECT player_id, program_id FROM orders WHERE id = ${id}`);
    const mine = await orderOf(tester.orderId);
    await withoutGuards(production, async (tx) => {
      const set = first(await tx<{ id: string }[]>`INSERT INTO trivia_sets (program_id, position, title) VALUES (${mine.program_id}, 77, 'S') RETURNING id`);
      const question = first(await tx<{ id: string }[]>`INSERT INTO questions (set_id, position, prompt, points, timer_seconds) VALUES (${set.id}, 1, 'p', 10, 20) RETURNING id`);
      const attempt = first(await tx<{ id: string }[]>`INSERT INTO set_attempts (player_id, set_id) VALUES (${mine.player_id}, ${set.id}) RETURNING id`);
      const answer = first(await tx<{ id: string }[]>`INSERT INTO attempt_questions (attempt_id, question_id, position, permutation) VALUES (${attempt.id}, ${question.id}, 1, '{}') RETURNING id`);
      await tx`INSERT INTO answer_reveals (answer_id, reveals, first_revealed_at, last_revealed_at) VALUES (${answer.id}, 1, now(), now())`;
      await tx`INSERT INTO player_program_stats (player_id, program_id) VALUES (${mine.player_id}, ${mine.program_id})`;
      await tx`INSERT INTO magic_links (player_id, channel, token_hash, expires_at) VALUES (${mine.player_id}, 'email', ${randomBytes(32)}, now())`;
      const event = first(await tx<{ id: string }[]>`INSERT INTO conversion_events (order_id, sink, kind, txid, event_id) VALUES (${tester.orderId}, 'meta', 'mo', 'x', ${randomUUID()}) RETURNING id`);
      await tx`INSERT INTO conversion_attempts (conversion_event_id, attempt) VALUES (${event.id}, 1)`;
      const userId = `u_${suffix()}`;
      await tx`INSERT INTO player_auth."user" (id, name, email, "emailVerified") VALUES (${userId}, 'x', ${`${userId}@example.test`}, false)`;
      await tx`INSERT INTO player_auth.session (id, "expiresAt", token, "userId", "updatedAt") VALUES (${`s_${userId}`}, now(), ${`t_${userId}`}, ${userId}, now())`;
      await tx`UPDATE players SET auth_user_id = ${userId} WHERE id = ${mine.player_id}`;
    });
    const already = await dangling(production);
    expect(await resetTester(production, tester.phone)).toBe(1);
    expect(await production`SELECT 1 FROM orders WHERE id = ${tester.orderId}`).toHaveLength(0);
    expect(await production`SELECT 1 FROM players WHERE phone = ${tester.phone}`).toHaveLength(0);
    expect(await dangling(production)).toEqual(already);
    expect((await orderOf(other.orderId)).player_id).toBeTruthy();
    expect(await production`SELECT 1 FROM players WHERE phone = ${other.phone}`).toHaveLength(1);
    expect(await resetTester(production, tester.phone)).toBe(0);
  });

  it("clears the numbers the console asked for, once", async () => {
    await dev`INSERT INTO app_settings (key, value) VALUES (${DEV_RESET_SETTING}, '["+6281200000001"]') ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
    const sync = createDevSync(config, production, dev, log);
    expect(await sync.resetOnce()).toBe(1);
    expect(await sync.resetOnce()).toBe(0);
  });
});

describe("production's WhatsApp numbers in the development copy", () => {
  it("caps new people per number, whatever the console saved", async () => {
    const session = await createSession();
    await production`UPDATE waha_sessions SET new_contact_cap = 200 WHERE id = ${session.id}`;
    await enforceMessagingLimits(production);
    expect(first(await production<{ n: number }[]>`SELECT new_contact_cap AS n FROM waha_sessions WHERE id = ${session.id}`).n).toBe(DEV_NEW_CONTACT_CAP);
  });

  it("never writes to a copied leaderboard number: the pool is told it is not on WhatsApp without asking anyone", async () => {
    const live = await liveProgram();
    await createDevSync(config, production, dev, log).importOnce();
    const copied = await dev<{ phone: string }[]>`SELECT p.phone FROM players p JOIN player_programs pp ON pp.player_id = p.id WHERE pp.program_id = ${live.programId}`;
    expect(copied).toHaveLength(3);
    const asked = { checkExists: () => Promise.reject(new Error("WhatsApp was asked")) } as unknown as Parameters<typeof resolveContact>[1];
    for (const { phone } of copied) expect(await resolveContact(dev, asked, "any", phone)).toEqual({ kind: "no_whatsapp" });
    // Run every few seconds: a repeat locks no row (a lock would leave its transaction id in xmax).
    await enforceMessagingLimits(dev);
    expect(await dev`SELECT DISTINCT xmax::text AS lock FROM wa_contacts WHERE phone = ANY (${copied.map((c) => c.phone)})`).toEqual([{ lock: "0" }]);
  });

  it("keeps a tester's message and deletes everyone else's, with its queue row", async () => {
    const tester = await paidOrder(await createDeliveryShop());
    const session = await createSession();
    const store = (fromJid: string) => storeInbound({ sessionName: session.name, messageId: `m_${suffix()}${suffix()}`, fromJid });
    const mine = await store(tester.chatId);
    const buyer = await store("628119998887@c.us");
    const waiting = await store("628119998886@c.us");
    const answered = await store("628119998885@c.us");
    await production`UPDATE waha_inbound SET processed_at = now() WHERE id IN (${mine.inboundId}, ${buyer.inboundId})`;
    await production`UPDATE waha_inbound SET processed_at = now(), replied_at = now() WHERE id = ${answered.inboundId}`;
    await enforceMessagingLimits(production);
    const left = await production<{ id: string }[]>`SELECT id FROM waha_inbound WHERE id IN (${mine.inboundId}, ${buyer.inboundId}, ${waiting.inboundId}, ${answered.inboundId})`;
    // The answered one holds "one reply an hour" for that person.
    expect(left.map((r) => r.id).sort()).toEqual([mine.inboundId, waiting.inboundId, answered.inboundId].sort());
    expect(await production`SELECT 1 FROM outbox WHERE id = ${buyer.outboxId}`).toHaveLength(0);
    expect(await production`SELECT 1 FROM outbox WHERE id = ${mine.outboxId}`).toHaveLength(1);
  });
});

describe("ghostPhone", () => {
  it("keeps the visible digits, never repeats a number, and gives up on a name without digits", () => {
    const one = ghostPhone("0812-3456-****", "a", new Set()) ?? "";
    expect(one).toMatch(/^\+628123456\d{4}$/);
    expect(ghostPhone("0812-3456-****", "a", new Set([one]))).not.toBe(one);
    expect(ghostPhone("***", "a", new Set())).toBeNull();
  });
});
