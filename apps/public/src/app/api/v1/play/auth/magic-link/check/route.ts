// POST /api/v1/play/auth/magic-link/check: does a magic link still work? The confirm page's first look; uses nothing up (lib/play/handlers.ts).
import { handleMagicLinkCheck } from "../../../../../../../lib/play/handlers.ts";
import { playRoute } from "../../../../../../../lib/play/route.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = playRoute("play.magic_link_check", handleMagicLinkCheck);
