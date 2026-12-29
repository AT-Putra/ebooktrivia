// The development copy (infra/devcopy) next to production on one VM: what its files must never do. The running proof is
// infra/verify/local/devcopy-sim.sh and `devcopy.sh status` on the VM.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isBlockedAddress } from "../../../packages/adapters/src/address-policy.ts";
import { parseQuadlet, type Quadlet } from "./quadlet.ts";

const ROOT = fileURLToPath(new URL("../../devcopy/", import.meta.url));
const read = (path: string): string => readFileSync(`${ROOT}${path}`, "utf8").replaceAll("\r\n", "\n");
const files = readdirSync(`${ROOT}quadlet`);
const containers = new Map<string, Quadlet>(files.filter((f) => f.endsWith(".container")).map((f) => [f.replace(".container", ""), parseQuadlet(f, read(`quadlet/${f}`))]));
const of = (name: string): Quadlet => {
  const q = containers.get(name);
  if (q === undefined) throw new Error(`no ${name}`);
  return q;
};
const networksOf = (name: string): string[] => of(name).get("Container", "Network").map((n) => n.split(".network")[0] ?? "");
const code = (text: string): string => text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");

describe("the development copy's units", () => {
  it("are all named dev-*, so provision.sh leaves them alone and nothing of production is replaced", () => {
    for (const f of files) expect(f).toMatch(/^dev-/);
    for (const [name, q] of containers) expect(q.get("Container", "ContainerName")).toEqual([name]);
    const production = readdirSync(fileURLToPath(new URL("../../quadlet/", import.meta.url)));
    expect(files.filter((f) => production.includes(f))).toEqual([]);
  });

  it("only dev-sync is on a production network, and none reads a production env file or writes a production directory", () => {
    for (const [name, q] of containers) {
      expect(networksOf(name).filter((n) => !n.startsWith("dev-")), name).toEqual(name === "dev-sync" ? ["ebt-data"] : []);
      for (const file of q.get("Container", "EnvironmentFile")) expect(file, name).toMatch(/^\/etc\/ebooktrivia\/devcopy\//);
      for (const volume of q.get("Container", "Volume")) {
        const [source = "", , options = ""] = volume.split(":");
        const own = /^(?:dev-[a-z]+\.volume$|\/srv\/(?:lp|data|sdk)-dev)/.test(source);
        expect(own || options.split(",").includes("ro"), `${name}: ${volume}`).toBe(true);
      }
    }
  });

  it("run the :dev images in development mode (the sandbox lock), without published ports or privileges", () => {
    for (const name of ["dev-public", "dev-admin", "dev-worker", "dev-sync"]) {
      expect(of(name).get("Container", "Image")[0], name).toMatch(/^localhost\/ebooktrivia\/[a-z]+:dev$/);
      expect(of(name).environment()["EBT_APP_MODE"], name).toBe("development");
    }
    for (const [name, q] of containers) {
      expect(q.get("Container", "PublishPort"), name).toEqual([]);
      expect([q.get("Container", "NoNewPrivileges"), q.get("Container", "DropCapability"), q.get("Container", "ReadOnly")], name).toEqual([["true"], ["all"], ["true"]]);
    }
  });

  it("come after production for the processors and before it for the out-of-memory killer", () => {
    for (const [name, q] of containers) {
      expect(q.get("Service", "CPUWeight"), name).toEqual(["20"]);
      expect(q.get("Container", "PodmanArgs"), name).toEqual(["--oom-score-adj=500"]);
    }
    expect(of("dev-sync").get("Unit", "Wants")).toEqual(["dev-postgres.service"]);
  });

  it("stay within about 2.3 GB of memory together, so production keeps its share", () => {
    const total = [...containers].filter(([name]) => name !== "dev-migrate").reduce((sum, [, q]) => sum + Number((q.get("Container", "Memory")[0] ?? "").replace("m", "")), 0);
    expect(total).toBeGreaterThan(1000);
    expect(total).toBeLessThanOrEqual(2304);
  });

  it("give each address to one container, inside its network, and no outbound call can reach them (address policy)", () => {
    const subnet = (network: string) => (/^Subnet=(\d+\.\d+\.\d+)\.0\/24$/m.exec(read(`quadlet/${network}.network`))?.[1] ?? "?") + ".";
    const used = [...containers.values(), parseQuadlet("caddy", read("files/caddy-devcopy.conf"))].flatMap((q) => q.get("Container", "Network"));
    expect(new Set(used).size).toBe(used.length);
    for (const entry of used.filter((n) => n.startsWith("dev-"))) {
      const [network = "", ip = ""] = entry.split(".network:ip=");
      expect(ip.startsWith(subnet(network)), entry).toBe(true);
      // Like ebt-preflight: Caddy's public api site is the only thing there.
      if (network !== "dev-preflight") expect(isBlockedAddress(ip, { allowPrivate: true, allowLoopback: false }), entry).toBe(true);
    }
    for (const network of ["dev-data", "dev-admin", "dev-preflight"]) expect(read(`quadlet/${network}.network`)).toMatch(/^Internal=true$/m);
  });
});

describe("production's side", () => {
  it("the installer can be run as the runbook says: it is executable in git", () => {
    expect(execFileSync("git", ["ls-files", "-s", "devcopy.sh"], { cwd: ROOT, encoding: "utf8" })).toMatch(/^100755 /);
  });

  it("admits the reader from dev-sync's address only", () => {
    const hba = readFileSync(fileURLToPath(new URL("../../provision/files/postgres/pg_hba.conf", import.meta.url)), "utf8");
    const lines = hba.split(/\r?\n/).filter((l) => l.includes("ebt_devsync"));
    const ip = of("dev-sync").get("Container", "Network").find((n) => n.startsWith("ebt-data"))?.split("ip=")[1] ?? "?";
    expect(lines.map((l) => l.trim().split(/\s+/))).toEqual([["host", "ebooktrivia", "ebt_devsync", `${ip}/32`, "scram-sha-256"]]);
  });

  it("the script restarts nothing of production but Caddy, after checking its configuration", () => {
    const script = code(read("devcopy.sh"));
    // "$1" and "$unit" are only ever names of UNITS or of files in quadlet/, which are all the copy's own.
    const own = /^UNITS=\(([^)]*)\)$/m.exec(script)?.[1]?.split(" ") ?? [];
    expect(own.length > 0 && own.every((u) => u.startsWith("dev-"))).toBe(true);
    const touched = [...script.matchAll(/user_systemctl (?:restart|stop|start|disable) "?([^\s";]+)/g)].map((m) => m[1] ?? "");
    expect(touched.filter((u) => !/^(?:dev-[a-z]+|caddy|\$1|\$unit)\.service$/.test(u))).toEqual([]);
    const installs = script.slice(script.indexOf("install_all() {"), script.indexOf("check_caddy() {"));
    expect(installs.indexOf("if ! check_caddy; then")).toBeGreaterThan(0);
    expect(installs.indexOf("if ! check_caddy; then")).toBeLessThan(installs.indexOf("restart caddy.service"));
    // A site file that does not validate, or that Caddy does not start with, is not left for production's next start.
    expect(installs.match(/drop_caddy_files/g)).toHaveLength(2);
  });
});

describe("the development sites (dev.Caddyfile)", () => {
  const sites = code(read("dev.Caddyfile"));
  const site = (host: string): string => new RegExp(`^${host}\\.\\{\\$DEV_DOMAIN\\} \\{\\n([\\s\\S]*?)^\\}`, "m").exec(sites)?.[1] ?? "";

  it("proxy to the development containers only", () => {
    const upstreams = [...sites.matchAll(/(?:reverse_proxy|forward_auth) (\S+)/g)].map((m) => m[1]);
    expect([...new Set(upstreams)].sort()).toEqual(["dev-admin:3000", "dev-public:3000"]);
    expect(sites).not.toMatch(/public_upstreams|\{\$DOMAIN\}|\/srv\/lp\/|\/srv\/sdk\b(?!-dev)/);
  });

  it("ask for the shared password before every page of play, order and the landing page, ahead of the app", () => {
    for (const host of ["play", "order", "landing"]) {
      const body = site(host);
      const gate = body.lastIndexOf("import dev_gate");
      expect(gate, host).toBeGreaterThan(0);
      expect(gate, host).toBeLessThan(Math.max(body.lastIndexOf("import dev_public"), body.lastIndexOf("file_server")));
    }
    expect([...site("play").matchAll(/handle (\S+) \{/g)].map((m) => m[1])).toEqual(["/api/v1/dev/gate"]);
    expect([...site("order").matchAll(/handle (\S+) \{/g)].map((m) => m[1])).toEqual(["/api/v1/order/*"]);
  });

  it("let no advertising vendor load on the landing page", () => {
    expect(site("landing")).not.toMatch(/facebook|tiktok|google(?:tagmanager|adservices|ads)|doubleclick/);
  });
});
