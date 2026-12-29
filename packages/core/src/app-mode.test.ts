import { describe, expect, it } from "vitest";
import { appMode, gatewayEnvironment } from "./app-mode.ts";

describe("appMode", () => {
  it("is production unless development is asked for by name", () => {
    expect(appMode({})).toBe("production");
    expect(appMode({ EBT_APP_MODE: "" })).toBe("production");
    expect(appMode({ EBT_APP_MODE: "production" })).toBe("production");
    expect(appMode({ EBT_APP_MODE: "development" })).toBe("development");
  });
  it.each(["dev", "Development", " development", "sandbox"])("refuses %j instead of guessing", (value) => {
    expect(() => appMode({ EBT_APP_MODE: value })).toThrow("EBT_APP_MODE");
  });
});

describe("gatewayEnvironment: the sandbox lock", () => {
  it.each(["production", "sandbox", undefined, null, 1, "live"])("development mode is sandbox whatever is stored (%j)", (stored) => {
    expect(gatewayEnvironment(stored, "development")).toBe("sandbox");
  });
  it("production mode follows the stored setting and fails closed on anything else", () => {
    expect(gatewayEnvironment("production", "production")).toBe("production");
    expect(gatewayEnvironment("sandbox", "production")).toBe("sandbox");
    for (const bad of [undefined, null, "", "live", 1]) expect(gatewayEnvironment(bad, "production")).toBeNull();
  });
});
