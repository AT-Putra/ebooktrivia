// The one shared password of the development copy (EBT_APP_MODE=development, app-mode.ts). The Owner sets it in that copy's console; the
// people they give it to enter it once and hold a signed pass (a cookie) for every development host.
//
//   - Stored (app_settings dev.access_password, development database only) as scrypt with a random salt, never in plain text.
//   - The pass is `<version>.<expiry>.<HMAC>`: the version is random per saved password, so saving a new one signs everyone out.
//   - No password set, a malformed record or a missing key: nobody passes (fail closed).
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const DEV_ACCESS_SETTING = "dev.access_password";
/** Phone numbers whose test data the console asked to clear (a JSON list); apps/worker dev-sync.ts clears them and empties the list. */
export const DEV_RESET_SETTING = "dev.reset_requests";
export const DEV_ACCESS_COOKIE = "__Secure-ebt_dev";
export const DEV_ACCESS_TTL_MS = 30 * 24 * 3_600_000;
export const DEV_PASSWORD_MIN = 10;
export const DEV_PASSWORD_MAX = 128;

export interface DevAccessRecord {
  readonly version: string;
  readonly salt: string;
  readonly hash: string;
}

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const HASH_BYTES = 32;
const hashOf = (password: string, salt: Buffer): Buffer => scryptSync(password.normalize("NFC"), salt, HASH_BYTES, SCRYPT);

export function createDevAccess(password: string): DevAccessRecord {
  if (password.length < DEV_PASSWORD_MIN || password.length > DEV_PASSWORD_MAX) {
    throw new RangeError(`the password must have ${String(DEV_PASSWORD_MIN)} to ${String(DEV_PASSWORD_MAX)} characters`);
  }
  const salt = randomBytes(16);
  return { version: randomBytes(9).toString("base64url"), salt: salt.toString("base64url"), hash: hashOf(password, salt).toString("base64url") };
}

/** The stored record, or null when there is none or it is not one of ours. */
export function parseDevAccess(value: unknown): DevAccessRecord | null {
  if (typeof value !== "object" || value === null) return null;
  const { version, salt, hash } = value as Partial<Record<keyof DevAccessRecord, unknown>>;
  if (typeof version !== "string" || !/^[A-Za-z0-9_-]{12}$/.test(version)) return null;
  if (typeof salt !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(salt)) return null;
  if (typeof hash !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(hash)) return null;
  return { version, salt, hash };
}

export function devPasswordMatches(record: DevAccessRecord, password: string): boolean {
  if (password.length === 0 || password.length > DEV_PASSWORD_MAX) return false;
  return timingSafeEqual(hashOf(password, Buffer.from(record.salt, "base64url")), Buffer.from(record.hash, "base64url"));
}

const signature = (key: Uint8Array, version: string, expires: number): Buffer =>
  createHmac("sha256", key).update(`ebooktrivia/dev-access/v1|${version}|${String(expires)}`).digest();

export function issueDevPass(record: DevAccessRecord, key: Uint8Array, now: Date): string {
  const expires = now.getTime() + DEV_ACCESS_TTL_MS;
  return `${record.version}.${String(expires)}.${signature(key, record.version, expires).toString("base64url")}`;
}

export function devPassValid(pass: string | undefined, record: DevAccessRecord, key: Uint8Array, now: Date): boolean {
  const match = /^([A-Za-z0-9_-]{12})\.([0-9]{13})\.([A-Za-z0-9_-]{43})$/.exec(pass ?? "");
  if (match === null) return false;
  const [, version = "", expiresText = "", mac = ""] = match;
  const expires = Number(expiresText);
  if (!timingSafeEqual(signature(key, version, expires), Buffer.from(mac, "base64url"))) return false;
  return version === record.version && expires > now.getTime();
}

/**
 * Where to go after the password: the page that asked, only when it is an https page of the development domain itself (no open redirect).
 */
export function devReturnUrl(raw: string | null, domain: string): string {
  const fallback = `https://play.${domain}/`;
  if (raw === null || raw.length > 2048) return fallback;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fallback;
  }
  const ours = url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "" && url.hostname.endsWith(`.${domain}`);
  return ours ? url.href : fallback;
}
