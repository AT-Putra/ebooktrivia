// What a payment gateway call can fail with, the same for Midtrans and Duitku: the checkout decides with it whether a transaction may
// exist at the gateway, and the worker whether to ask again.
import { type HttpResponse, isRecord } from "./http.ts";
import { isSafeFetchError } from "./safe-fetch.ts";

export type GatewayErrorCode = "rejected" | "unauthorized" | "unavailable" | "bad_response" | "bad_signature";

export interface GatewayErrorOptions {
  readonly retryable?: boolean;
  readonly messages?: readonly string[];
  readonly cause?: unknown;
}

export class GatewayError extends Error {
  readonly code: GatewayErrorCode;
  /** Safe to retry later (network, timeout, 5xx); a rejection or a bad signature is not. */
  readonly retryable: boolean;
  readonly messages: readonly string[];
  constructor(code: GatewayErrorCode, message: string, options: GatewayErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = "GatewayError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.messages = options.messages ?? [];
  }
}

/** Statuses that ask the client to come back later. */
export const RETRY_LATER: ReadonlySet<number> = new Set([408, 429]);
export const isRetryLater = (status: number): boolean => status >= 500 || RETRY_LATER.has(status);

/** The body could not be read (timeout, abort, reset): transient, unlike a body that is not JSON. */
function isTransientReadError(error: unknown): boolean {
  if (isSafeFetchError(error)) return error.code === "timeout" || error.code === "request_failed";
  if (error instanceof DOMException) return error.name === "TimeoutError" || error.name === "AbortError";
  return error instanceof TypeError;
}

/** The JSON object of a gateway's answer; anything else is a GatewayError made by `fail` (the gateway's own class). */
export async function gatewayJson(
  gateway: string,
  response: HttpResponse,
  fail: (code: GatewayErrorCode, message: string, options: GatewayErrorOptions) => GatewayError,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (isTransientReadError(error)) throw fail("unavailable", `${gateway} answer could not be read`, { retryable: true, cause: error });
    throw fail("bad_response", `${gateway} answered ${String(response.status)} without JSON`, { retryable: isRetryLater(response.status), cause: error });
  }
  if (!isRecord(body)) throw fail("bad_response", `${gateway} answered with a non-object body`, { retryable: response.status >= 500 });
  return body;
}
