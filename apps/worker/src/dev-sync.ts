// `--role=dev-sync`: keeps the DEVELOPMENT copy showing live production (program, prizes, texts, landing page, leaderboard) and clears
// testers who asked to start over. One direction only.
//
//   reads   production, as a login that can do nothing but call public.dev_export() (packages/db/sql/dev-export.sql);
//           /srv/lp, mounted read-only (the live landing page's files);
//   writes  the development database, and the development landing directory.
//
// It refuses to start unless (1) EBT_APP_MODE=development, (2) the database it writes carries the marker app_settings
// deployment.environment = "development", which production never has, and (3) the two connections reach two different PostgreSQL servers
// (their system identifiers differ), so a mixed-up URL cannot make it write to production.
//
//   DEV_SYNC_SOURCE_URL   production, login ebt_devsync        DEV_SYNC_TARGET_URL   the development database, a superuser login
//   DEV_ACCESS_KEY        the key of the shared password's pass (public.env has the same): derives the landing-page key
//   DOMAIN                the development domain; the landing page is https://landing.<DOMAIN>/
//   DEV_SYNC_LP_SOURCE    default /srv/lp                      DEV_SYNC_LP_TARGET    default /srv/lp-dev
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { decodeSecretKey, DEV_ACCESS_SETTING, DEV_RESET_SETTING, normalizeHost, parseDevAccess } from "@ebooktrivia/core";
import { PG_CONNECTION_OPTIONS } from "@ebooktrivia/db/connection";
import postgres from "postgres";
import { devLpKey, type DevExport, enforceMessagingLimits, importDevExport, parseDevExport, resetTester } from "./dev-import.ts";
import { ConfigError, deploymentMode, type Env, int, type LogLevel, logLevel, optional, postgresUrl, required } from "./env.ts";
import { createLogger, type Logger } from "./log.ts";
import { startLoop } from "./loop.ts";
import { onShutdown } from "./shutdown.ts";

export interface DevSyncConfig {
  readonly logLevel: LogLevel;
  readonly sourceUrl: string;
  readonly targetUrl: string;
  readonly key: Buffer;
  readonly domain: string;
  readonly lpSource: string;
  readonly lpTarget: string;
  readonly importIntervalMs: number;
  readonly resetIntervalMs: number;
}

export function loadDevSyncConfig(env: Env): DevSyncConfig {
  if (deploymentMode(env) !== "development") throw new ConfigError("dev-sync runs only with EBT_APP_MODE=development");
  const domain = required(env, "DOMAIN");
  if (normalizeHost(domain) !== domain) throw new ConfigError("DOMAIN must be a lowercase host name");
  let key: Buffer;
  try {
    key = decodeSecretKey(required(env, "DEV_ACCESS_KEY"), "hex");
  } catch {
    throw new ConfigError("DEV_ACCESS_KEY must be at least 32 bytes of canonical hex");
  }
  const directory = (name: string, fallback: string): string => {
    const path = optional(env, name) ?? fallback;
    if (!isAbsolute(path)) throw new ConfigError(`${name} must be an absolute path`);
    return path;
  };
  return {
    logLevel: logLevel(env),
    sourceUrl: postgresUrl(env, "DEV_SYNC_SOURCE_URL"),
    targetUrl: postgresUrl(env, "DEV_SYNC_TARGET_URL"),
    key,
    domain,
    lpSource: directory("DEV_SYNC_LP_SOURCE", "/srv/lp"),
    lpTarget: directory("DEV_SYNC_LP_TARGET", "/srv/lp-dev"),
    importIntervalMs: int(env, "DEV_SYNC_INTERVAL_MS", 60_000, 1000, 3_600_000),
    resetIntervalMs: int(env, "DEV_SYNC_RESET_INTERVAL_MS", 3000, 100, 60_000),
  };
}

const serverId = async (sql: postgres.Sql): Promise<string> => {
  const [row] = await sql<{ id: string }[]>`SELECT system_identifier::text AS id FROM pg_catalog.pg_control_system()`;
  if (row === undefined) throw new ConfigError("a database did not identify itself");
  return row.id;
};

/** The two checks that make a write to production impossible by configuration mistake; see the top of the file. */
export async function assertDevelopmentTarget(source: postgres.Sql, target: postgres.Sql): Promise<void> {
  const [marker] = await target<{ value: unknown }[]>`SELECT value FROM public.app_settings WHERE key = 'deployment.environment'`;
  if (marker?.value !== "development") throw new ConfigError("DEV_SYNC_TARGET_URL is not a development database (no deployment.environment marker): nothing was written");
  if ((await serverId(source)) === (await serverId(target))) throw new ConfigError("DEV_SYNC_SOURCE_URL and DEV_SYNC_TARGET_URL are the same PostgreSQL server: nothing was written");
}

/** Any address of an ebooktrivia API: the SDK's files and the checkout calls. */
const API_ADDRESS = /https?:\/\/(api\.[a-z0-9.-]+)\/(?:sdk|api)\/v1/gi;
const SDK_TAG = /https:\/\/api\.[a-z0-9.-]+(\/sdk\/v1\.js"\s+data-lp=")lp_[0-9A-Za-z]{8,40}"/g;

/** The live page's files with the SDK tag pointing at the development API; swapped in as a whole. */
export async function publishLanding(source: string, target: string, page: { readonly id: string; readonly version: number }, domain: string, lpKey: string): Promise<void> {
  const next = join(target, "next");
  const old = join(target, "old");
  await mkdir(target, { recursive: true });
  await Promise.all([rm(next, { recursive: true, force: true }), rm(old, { recursive: true, force: true })]);
  await cp(join(source, "versions", page.id, String(page.version)), next, { recursive: true });
  let tags = 0;
  for (const entry of await readdir(next, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.html?$/i.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    const html = (await readFile(path, "utf8")).replace(SDK_TAG, (_, middle: string) => {
      tags++;
      return `https://api.${domain}${middle}${lpKey}"`;
    });
    // A page still calling production's API would create real orders: never publish it.
    if ([...html.matchAll(API_ADDRESS)].some((m) => m[1]?.toLowerCase() !== `api.${domain}`)) throw new Error("the landing page still calls another API after the redirect; it was not published");
    await writeFile(path, html);
  }
  if (tags === 0) throw new Error("the landing page has no SDK tag to redirect; it was not published");
  await rename(join(target, "current"), old).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  });
  await rename(next, join(target, "current"));
  await rm(old, { recursive: true, force: true });
}

export interface DevSync {
  /** Reads production and applies it when it changed (or when the shared password did). True when something was written. */
  readonly importOnce: () => Promise<boolean>;
  readonly resetOnce: () => Promise<number>;
}

export function createDevSync(config: DevSyncConfig, source: postgres.Sql, target: postgres.Sql, log: Logger): DevSync {
  let applied: string | undefined;
  let landing: string | undefined;
  return {
    importOnce: async () => {
      const [row] = await source<{ dump: unknown }[]>`SELECT public.dev_export() AS dump`;
      const dump: DevExport = parseDevExport(row?.dump);
      const [setting] = await target<{ value: unknown }[]>`SELECT value FROM public.app_settings WHERE key = ${DEV_ACCESS_SETTING}`;
      const version = parseDevAccess(setting?.value)?.version ?? "none";
      const digest = createHash("sha256").update(`${version}|${JSON.stringify(dump)}`).digest("hex");
      const lpKey = (id: string): string => devLpKey(config.key, version, id);
      const changed = digest !== applied;
      if (changed) {
        await importDevExport(target, dump, { lpKey, lpHost: `landing.${config.domain}` });
        applied = digest;
        log.info({ players: dump.players.length, landingPages: dump.landing_pages.length }, "development copy updated from production");
      }
      const page = dump.landing_pages[0];
      const wanted = page === undefined ? undefined : `${page.id}|${String(page.version)}|${lpKey(page.id)}`;
      if (page !== undefined && wanted !== landing) {
        await publishLanding(config.lpSource, config.lpTarget, page, config.domain, lpKey(page.id));
        landing = wanted;
        log.info({ version: page.version }, "development landing page published");
      }
      return changed;
    },
    resetOnce: async () => {
      const [row] = await target<{ value: unknown }[]>`SELECT value FROM public.app_settings WHERE key = ${DEV_RESET_SETTING}`;
      const phones = Array.isArray(row?.value) ? row.value.filter((p): p is string => typeof p === "string") : [];
      for (const phone of phones) {
        const orders = await resetTester(target, phone);
        await target`UPDATE public.app_settings SET value = value - ${phone}::text WHERE key = ${DEV_RESET_SETTING}`;
        log.info({ orders }, "a tester was reset");
      }
      // The copied leaderboard may have shared a row with the tester: apply production again.
      if (phones.length > 0) applied = undefined;
      return phones.length;
    },
  };
}

export async function runDevSync(env: Env): Promise<void> {
  const config = loadDevSyncConfig(env);
  const log = createLogger({ level: config.logLevel, role: "dev-sync" });
  const connect = (url: string): postgres.Sql => postgres(url, { ...PG_CONNECTION_OPTIONS, max: 2, onnotice: () => undefined });
  const source = connect(config.sourceUrl);
  const target = connect(config.targetUrl);
  try {
    await assertDevelopmentTarget(source, target);
  } catch (error) {
    await Promise.all([source.end({ timeout: 5 }), target.end({ timeout: 5 })]);
    throw error;
  }
  const sync = createDevSync(config, source, target, log);
  const imports = startLoop({ name: "dev_import", intervalMs: config.importIntervalMs, log }, async () => {
    await sync.importOnce();
    return false;
  });
  const resets = startLoop({ name: "dev_reset", intervalMs: config.resetIntervalMs, log }, async () => {
    await enforceMessagingLimits(target);
    await sync.resetOnce();
    return false;
  });
  log.info("dev-sync started");
  onShutdown(async () => {
    await Promise.all([imports.stop(), resets.stop()]);
    await Promise.all([source.end({ timeout: 5 }), target.end({ timeout: 5 })]);
  }, log);
}
