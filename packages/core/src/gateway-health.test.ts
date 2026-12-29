import { describe, expect, it } from "vitest";
import { GATEWAY_HEALTHY, type GatewayHealth, nextGatewayHealth } from "./gateway-health.ts";

/** The status after each check: "x" failed, "." good. */
const run = (checks: string, from: GatewayHealth = GATEWAY_HEALTHY): string => {
  let state = from;
  return Array.from(checks, (c) => ((state = nextGatewayHealth(state, c === ".")), state.status === "up" ? "U" : "D")).join("");
};

describe("nextGatewayHealth", () => {
  it("is down after three failed checks in a row, not after three in total", () => {
    expect(run("xx.xx.xxx")).toBe("UUUUUUUUD");
  });
  it("is back after five good checks in a row; one failure starts the count again", () => {
    expect(run("....x.....", { status: "down", streak: 0 })).toBe("DDDDDDDDDU");
  });
  it("stays as it is while nothing changes", () => {
    expect(run("......")).toBe("UUUUUU");
    expect(run("xxxxxx", { status: "down", streak: 0 })).toBe("DDDDDD");
    expect(nextGatewayHealth({ status: "up", streak: 2 }, true)).toEqual({ status: "up", streak: 0 });
  });
});
