// When a payment gateway counts as down and as back (Owner decision 2026-12-29: new orders go to the other gateway while one is down, and
// the Owner is told). One failed check is an accident; the way back takes longer than the way out, so a gateway that comes and goes does
// not make orders and alerts jump with it.
export const GATEWAY_DOWN_AFTER = 3;
export const GATEWAY_UP_AFTER = 5;

export interface GatewayHealth {
  readonly status: "up" | "down";
  /** Checks in a row against the current status: failed ones while up, good ones while down. */
  readonly streak: number;
}

export const GATEWAY_HEALTHY: GatewayHealth = { status: "up", streak: 0 };

/** The state after one more check. The status changed when it differs from `before.status`. */
export function nextGatewayHealth(before: GatewayHealth, ok: boolean): GatewayHealth {
  if (ok === (before.status === "up")) return { status: before.status, streak: 0 };
  const streak = before.streak + 1;
  if (before.status === "up") return streak >= GATEWAY_DOWN_AFTER ? { status: "down", streak: 0 } : { status: "up", streak };
  return streak >= GATEWAY_UP_AFTER ? { status: "up", streak: 0 } : { status: "down", streak };
}
