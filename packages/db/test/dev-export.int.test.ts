// sql/dev-export.sql: the development copy's login on this database can do one thing, call dev_export(), and what it returns holds no
// real question, buyer, key or secret.
import { randomBytes } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { PG_CONNECTION_OPTIONS } from "../src/connection.ts";
import { sql, sqlState, suffix } from "./db.ts";
import { createLandingPage, createPlayer, createProgram, createTriviaSet, orderRow } from "./fixtures.ts";

const login = { name: `ebt_devsync_${randomBytes(4).toString("hex")}`, password: randomBytes(18).toString("hex") };
let reader: postgres.Sql;

interface Export {
  readonly v: number;
  readonly programs: { id: string; slug: string }[];
  readonly sets: { id: string; program_id: string }[];
  readonly questions: { set_id: string; position: number; points: number; timer_seconds: number }[];
  readonly legal_pages: { id: string }[];
  readonly players: { id: string; program_id: string; masked_name: string; masked_phone: string; score: number | null }[];
}
const read = async (): Promise<Export> => {
  const [row] = await reader<{ dump: Export }[]>`SELECT public.dev_export() AS dump`;
  if (row === undefined) throw new Error("no export");
  return row.dump;
};

beforeAll(async () => {
  await sql.unsafe(`CREATE ROLE ${login.name} LOGIN PASSWORD '${login.password}' IN ROLE dev_export`);
  const url = new URL(inject("dbUrl"));
  url.username = login.name;
  url.password = login.password;
  reader = postgres(url.toString(), { ...PG_CONNECTION_OPTIONS, max: 1, onnotice: () => undefined });
});
afterAll(async () => {
  await reader.end();
  await sql.unsafe(`DROP ROLE ${login.name}`);
});

describe("what the development copy may do on this database", () => {
  it("reads no table, writes no table and runs no other function of ours", async () => {
    const tables = await sql<{ name: string }[]>`SELECT schemaname || '.' || tablename AS name FROM pg_tables WHERE schemaname IN ('public', 'player_auth', 'admin_auth', 'drizzle')`;
    expect(tables.length).toBeGreaterThan(50);
    for (const { name } of tables) {
      for (const statement of [`SELECT 1 FROM ${name} LIMIT 1`, `INSERT INTO ${name} DEFAULT VALUES`, `DELETE FROM ${name}`, `TRUNCATE ${name}`]) {
        expect(await sqlState(reader.unsafe(statement)), statement).toBe("42501");
      }
    }
    const functions = await sql<{ sig: string }[]>`
      SELECT p.oid::regprocedure::text AS sig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public', 'player_auth', 'admin_auth') AND has_function_privilege(${login.name}, p.oid, 'EXECUTE')`;
    expect(functions.map((f) => f.sig.replace("public.", ""))).toEqual(["dev_export()"]);
  });

  it("creates nothing: no table, no temporary table, no schema", async () => {
    for (const statement of ["CREATE TABLE public.x (a int)", "CREATE TEMP TABLE x (a int)", "CREATE SCHEMA x"]) expect(await sqlState(reader.unsafe(statement)), statement).toBe("42501");
  });

  it("no app login may call the export", async () => {
    for (const role of ["public_rw", "admin_rw", "worker_rw", "internal_rw"]) {
      const [row] = await sql<{ may: boolean }[]>`SELECT has_function_privilege(${role}, 'public.dev_export()', 'EXECUTE') AS may`;
      expect(row?.may, role).toBe(false);
    }
  });
});

describe("what the export holds", () => {
  it("shows published programs with masked players, and never a question's text, a buyer, a key or a pixel", async () => {
    const mark = suffix();
    const { programId, productId } = await createProgram();
    const { setId } = await createTriviaSet(programId);
    await sql`UPDATE questions SET prompt = ${`RAHASIA-${mark}`}, explanation = ${`JAWABAN-${mark}`} WHERE set_id = ${setId}`;
    await sql`UPDATE question_options SET label = label || ${`-OPSI-${mark}`} WHERE question_id IN (SELECT id FROM questions WHERE set_id = ${setId})`;
    const { playerId, phone } = await createPlayer({ programId, eligible: true });
    await sql`UPDATE players SET name = 'Siti Rahmawati', email = ${`siti-${mark}@example.test`} WHERE id = ${playerId}`;
    const lp = await createLandingPage(programId);
    await sql`UPDATE landing_pages SET pixels = ${sql.json({ meta: "1234567890" })} WHERE id = ${lp}`;
    const [page] = await sql<{ lp_key: string }[]>`SELECT lp_key FROM landing_pages WHERE id = ${lp}`;
    await sql`INSERT INTO orders ${sql({ ...orderRow({ landingPageId: lp, programId, productId }), buyer_email: `buyer-${mark}@example.test` })}`;
    await sql`INSERT INTO legal_pages (program_id, kind, version, title, body) VALUES (${programId}, 'terms', 1, 'Draf', ${`DRAF-${mark}`})`;
    const draft = await createProgram({ status: "draft" });

    const dump = await read();
    const text = JSON.stringify(dump);
    for (const secret of [mark, "Siti", "Rahmawati", phone, phone.slice(1), phone.slice(-4) + '"', playerId, page?.lp_key ?? "?", "1234567890", draft.programId]) expect(text, secret).not.toContain(secret);
    expect(dump.v).toBe(1);
    expect(dump.programs.some((p) => p.id === programId)).toBe(true);
    expect(dump.questions.filter((q) => q.set_id === setId).map((q) => Object.keys(q).sort())).toEqual(Array.from({ length: 2 }, () => ["points", "position", "set_id", "timer_seconds"]));
    const player = dump.players.find((p) => p.program_id === programId);
    expect(player).toMatchObject({ masked_name: "S*** R***", masked_phone: `0${phone.slice(3, 6)}-${phone.slice(6, -4)}-****`, score: null });
  });

  it("keeps a player's id stable between two reads, so the copy updates rows instead of adding them", async () => {
    const { programId } = await createProgram();
    await createPlayer({ programId, eligible: true });
    const id = (dump: Export) => dump.players.find((p) => p.program_id === programId)?.id;
    expect(id(await read())).toBe(id(await read()));
  });
});
