// The password page of the development copy (lib/dev-gate.ts); 404 in production.
import { gatePage, gateSubmit } from "../../../../../lib/dev-gate.ts";
import { runtimeOrUnavailable } from "../../../../../lib/runtime.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const notFound = (): Response => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });

export async function GET(request: Request): Promise<Response> {
  const rt = await runtimeOrUnavailable("dev.gate");
  if (rt instanceof Response) return rt;
  return rt.devGate === null ? notFound() : gatePage(rt.devGate, request);
}

export async function POST(request: Request): Promise<Response> {
  const rt = await runtimeOrUnavailable("dev.gate");
  if (rt instanceof Response) return rt;
  return rt.devGate === null ? notFound() : gateSubmit(rt.devGate, request);
}
