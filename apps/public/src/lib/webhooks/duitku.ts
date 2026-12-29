// POST /api/v1/webhooks/duitku: Duitku's callback inbox. The same rules, order of checks, limits and inbox as the Midtrans webhook
// (midtrans.ts); what differs is the form body and the signature (version 2, over the payment result too). It decides nothing: the
// worker asks Duitku for the status. Duitku repeats a callback up to five times unless it gets a 200.
import { randomUUID } from "node:crypto";
import { isMidtransOrderId, parseDuitkuCallback, verifyDuitkuCallback } from "@ebooktrivia/adapters";
import { readRawBody } from "../http.ts";
import type { Logger } from "../log.ts";
import { answer, type MidtransWebhookDeps, storeNotification, webhookFailure, webhookRefusal } from "./midtrans.ts";

const MAX_BODY = 16 * 1024;

export async function handleDuitkuCallback(deps: MidtransWebhookDeps, request: Request): Promise<Response> {
  const requestId = randomUUID();
  const log: Logger = (level, event, fields, error) => {
    deps.log(level, event, { requestId, route: "webhook_duitku", ...fields }, error);
  };
  try {
    const bytes = await readRawBody(request, MAX_BODY);
    const callback = bytes === undefined ? undefined : parseDuitkuCallback(new TextDecoder().decode(bytes));
    if (callback === undefined) {
      log("warn", "webhook.duitku.refused", { reason: "invalid_body" });
      return answer("invalid");
    }
    const refused = await webhookRefusal(deps.valkey, "duitku", request.headers, log);
    if (refused !== null) return refused;
    if (!verifyDuitkuCallback(callback, await deps.serverKey(deps.sql, deps.opener))) {
      log("warn", "webhook.duitku.refused", { reason: "bad_signature" });
      return answer("signature");
    }
    if (!isMidtransOrderId(callback.merchantOrderId)) {
      log("warn", "webhook.duitku.ignored", { reason: "foreign_order_id" });
      return answer("ignored");
    }
    // The label tells the worker that money was announced: a status check that still says "pending" is then asked again.
    const transactionStatus = callback.resultCode === "00" ? "settlement" : "failure";
    const outcome = await storeNotification(deps.sql, {
      orderId: callback.merchantOrderId,
      transactionStatus,
      statusCode: callback.resultCode.slice(0, 8),
      signature: callback.signature,
      summary: callback.summary,
    });
    log("info", "webhook.duitku.stored", { outcome, status: transactionStatus });
    return answer("ok");
  } catch (error) {
    return webhookFailure("duitku", error, log);
  }
}
