// Caddy's forward_auth question of the development copy (lib/dev-gate.ts); 404 in production.
import { gateCheck } from "../../../../../../lib/dev-gate.ts";
import { runtimeOrUnavailable } from "../../../../../../lib/runtime.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request): Promise<Response> {
  const rt = await runtimeOrUnavailable("dev.gate.check");
  if (rt instanceof Response) return rt;
  return rt.devGate === null ? new Response(null, { status: 404, headers: { "cache-control": "no-store" } }) : gateCheck(rt.devGate, request);
}
