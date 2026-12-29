// The shared-password gate of the development copy, against PostgreSQL (as public_rw) and Valkey (ACL user `public`).
import { randomBytes } from "node:crypto";
import { createDevAccess, DEV_ACCESS_COOKIE, DEV_ACCESS_SETTING } from "@ebooktrivia/core";
import { beforeEach, describe, expect, it } from "vitest";
import { type DevGateDeps, GATE_LIMITS, gateCheck, gatePage, gateSubmit } from "../src/lib/dev-gate.ts";
import { captureLog, freshIp, newValkey, publicSql, root, valkey } from "./support.ts";

const domain = "trivia.dev.example.test";
const PASSWORD = "affiliate demo 2026";
const logs = captureLog();
const deps: DevGateDeps = { sql: publicSql, valkey, domain, key: randomBytes(32), log: logs.log };
const landing = `https://landing.${domain}/?cid=ABC`;

const setPassword = async (value: unknown): Promise<void> => {
  await root`INSERT INTO app_settings (key, value) VALUES (${DEV_ACCESS_SETTING}, ${JSON.stringify(value)}::text::jsonb) ON CONFLICT (key) DO UPDATE SET value = excluded.value`;
};
const clear = async (): Promise<void> => {
  await root`DELETE FROM app_settings WHERE key = ${DEV_ACCESS_SETTING}`;
};
const submit = (password: string, options: { ip?: string; to?: string; valkey?: DevGateDeps["valkey"] } = {}): Promise<Response> =>
  gateSubmit({ ...deps, valkey: options.valkey ?? valkey }, new Request(`https://play.${domain}/api/v1/dev/gate`, { method: "POST", headers: { "x-forwarded-for": options.ip ?? freshIp(), "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password, to: options.to ?? landing }) }));
const check = (cookie?: string): Promise<Response> =>
  gateCheck(deps, new Request(`https://play.${domain}/api/v1/dev/gate/check`, { headers: { "x-forwarded-host": `landing.${domain}`, "x-forwarded-uri": "/?cid=ABC", ...(cookie === undefined ? {} : { cookie }) } }));
const passOf = (response: Response): string => (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

beforeEach(async () => {
  await clear();
});

describe("the development gate", () => {
  it("sends a visitor without a pass to the password page, remembering the page they asked for", async () => {
    await setPassword(createDevAccess(PASSWORD));
    const response = await check();
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`https://play.${domain}/api/v1/dev/gate?to=${encodeURIComponent(landing)}`);
  });

  it("lets the right password through on every development host, and back to that page", async () => {
    await setPassword(createDevAccess(PASSWORD));
    const response = await submit(PASSWORD);
    expect([response.status, response.headers.get("location")]).toEqual([303, landing]);
    const cookie = response.headers.get("set-cookie") ?? "";
    for (const part of [`Domain=${domain}`, "Secure", "HttpOnly", "SameSite=Lax", "Path=/"]) expect(cookie).toContain(part);
    expect((await check(`other=1; ${passOf(response)}`)).status).toBe(204);
  });

  it("refuses a wrong password without a pass, and never logs or echoes what was typed", async () => {
    await setPassword(createDevAccess(PASSWORD));
    const response = await submit("my-secret-guess");
    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect((await response.text()) + logs.lines.join("")).not.toContain("my-secret-guess");
  });

  it("signs everyone out when the password is saved again", async () => {
    await setPassword(createDevAccess(PASSWORD));
    const pass = passOf(await submit(PASSWORD));
    expect((await check(pass)).status).toBe(204);
    await setPassword(createDevAccess("another password"));
    expect((await check(pass)).status).toBe(302);
  });

  it("lets nobody in while no password is set, the record is malformed, or Valkey is down (fail closed)", async () => {
    expect((await submit(PASSWORD)).status).toBe(503);
    await setPassword({ version: "x" });
    expect((await submit(PASSWORD)).status).toBe(503);
    expect((await check(`${DEV_ACCESS_COOKIE}=x`)).status).toBe(302);
    await setPassword(createDevAccess(PASSWORD));
    const down = await submit(PASSWORD, { valkey: await newValkey(1) });
    expect([down.status, down.headers.get("set-cookie")]).toEqual([503, null]);
  });

  it("limits the tries per address", async () => {
    await setPassword(createDevAccess(PASSWORD));
    const ip = freshIp();
    for (let i = 0; i < GATE_LIMITS.perIp; i++) expect((await submit("wrong password", { ip })).status).toBe(401);
    const limited = await submit(PASSWORD, { ip });
    expect([limited.status, limited.headers.get("set-cookie")]).toEqual([429, null]);
  });

  it("never sends anyone to another site, and escapes what it shows", async () => {
    await setPassword(createDevAccess(PASSWORD));
    expect((await submit(PASSWORD, { to: "https://evil.example/" })).headers.get("location")).toBe(`https://play.${domain}/`);
    const html = await gatePage(deps, new Request(`https://play.${domain}/api/v1/dev/gate?to=${encodeURIComponent(`https://play.${domain}/"><script>alert(1)</script>`)}`)).text();
    expect(html).not.toContain("<script>alert(1)");
  });
});
