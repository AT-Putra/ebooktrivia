// Development mode: a separate copy of the app (own containers, database and keys) that people can try end to end without paying.
// EBT_APP_MODE=development in that copy's env files is what makes it one; production never sets it.
//
// THE SANDBOX LOCK: in development mode gatewayEnvironment answers "sandbox" whatever the database says, so neither a copied setting nor
// a click in the console can make the copy charge real money. Every reader of a gateway environment goes through this function.

export type AppMode = "production" | "development";
export type GatewayEnvironment = "sandbox" | "production";

export const APP_MODE_ENV = "EBT_APP_MODE";

/** Unset is production; any value but "development" stops the process (a typo must not turn the lock off silently). */
export function appMode(env: Readonly<Record<string, string | undefined>>): AppMode {
  const raw = env[APP_MODE_ENV];
  if (raw === undefined || raw === "" || raw === "production") return "production";
  if (raw === "development") return "development";
  throw new RangeError(`${APP_MODE_ENV} must be production or development`);
}

/** The environment a payment gateway runs in, or null when the stored setting is missing or malformed. */
export function gatewayEnvironment(stored: unknown, mode: AppMode): GatewayEnvironment | null {
  if (mode === "development") return "sandbox";
  return stored === "sandbox" || stored === "production" ? stored : null;
}
