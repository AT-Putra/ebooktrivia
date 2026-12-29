import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createDevAccess, DEV_ACCESS_TTL_MS, devPassValid, devPasswordMatches, devReturnUrl, issueDevPass, parseDevAccess } from "./dev-access.ts";

const key = randomBytes(32);
const now = new Date("2026-12-29T08:00:00Z");
const record = createDevAccess("correct horse battery");

describe("the shared development password", () => {
  it("matches only the exact password and is never stored in plain text", () => {
    expect(devPasswordMatches(record, "correct horse battery")).toBe(true);
    for (const wrong of ["", "correct horse batterY", "correct horse battery ", "x".repeat(129)]) expect(devPasswordMatches(record, wrong), wrong).toBe(false);
    expect(JSON.stringify(record)).not.toContain("horse");
  });
  it("refuses a password that is too short or too long", () => {
    expect(() => createDevAccess("short")).toThrow(RangeError);
    expect(() => createDevAccess("x".repeat(129))).toThrow(RangeError);
  });
  it("reads back its own record and nothing else", () => {
    expect(parseDevAccess(JSON.parse(JSON.stringify(record)))).toEqual(record);
    for (const bad of [null, undefined, "x", {}, { ...record, hash: "" }, { ...record, salt: 1 }, { ...record, version: "a.b" }]) expect(parseDevAccess(bad)).toBeNull();
  });
});

describe("the pass", () => {
  const pass = issueDevPass(record, key, now);
  it("lasts 30 days", () => {
    expect(devPassValid(pass, record, key, now)).toBe(true);
    expect(devPassValid(pass, record, key, new Date(now.getTime() + DEV_ACCESS_TTL_MS - 1))).toBe(true);
    expect(devPassValid(pass, record, key, new Date(now.getTime() + DEV_ACCESS_TTL_MS))).toBe(false);
  });
  it("ends when the password is saved again, even the same one", () => {
    expect(devPassValid(pass, createDevAccess("correct horse battery"), key, now)).toBe(false);
  });
  it("is refused when forged, stretched or malformed", () => {
    const [version, expires, mac] = pass.split(".");
    const stretched = `${version ?? ""}.${String(Number(expires) + 1)}.${mac ?? ""}`;
    for (const bad of [undefined, "", "a.b.c", stretched, `${pass}x`, issueDevPass(record, randomBytes(32), now)]) expect(devPassValid(bad, record, key, now), String(bad)).toBe(false);
  });
});

describe("devReturnUrl", () => {
  const domain = "trivia.dev.example.test";
  it("returns to a page of the development domain", () => {
    expect(devReturnUrl(`https://landing.${domain}/?cid=1`, domain)).toBe(`https://landing.${domain}/?cid=1`);
  });
  it.each([null, "", "/x", "https://evil.test/", `https://evil.test/?.${domain}`, `http://play.${domain}/`, `https://play.${domain}.evil.test/`, `https://play.${domain}:8443/`, `https://a@play.${domain}/`, `https://evil${domain}/`, "javascript:alert(1)"])(
    "falls back to the play home for %j",
    (raw) => {
      expect(devReturnUrl(raw, domain)).toBe(`https://play.${domain}/`);
    },
  );
});
