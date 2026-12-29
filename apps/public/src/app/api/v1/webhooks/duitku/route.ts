// POST /api/v1/webhooks/duitku: lib/webhooks/duitku.ts. Server to server: POST only, no preflight, no CORS. Never cached, Node runtime.
import { runtimeOrUnavailable } from "../../../../../lib/runtime.ts";
import { handleDuitkuCallback } from "../../../../../lib/webhooks/duitku.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  const rt = await runtimeOrUnavailable("webhook_duitku");
  if (rt instanceof Response) return rt;
  return handleDuitkuCallback(rt.duitkuWebhooks, request);
}
