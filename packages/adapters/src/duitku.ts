// Duitku adapter (POP, redirect): create an invoice, ask for its status, check a callback. Facts and sources: docs/spikes/duitku.md.
//
//   - Every signature is version 2: hex HMAC-SHA256 with the project's API key. The older MD5 / SHA-256 forms are never sent nor accepted.
//   - As with Midtrans, a callback decides nothing. The worker asks Duitku for the status (getDuitkuStatus), which answers in the shape of
//     a Midtrans status, so the one paid predicate (confirmSettlement), the order machine and the reports serve both gateways.
//   - The status answer carries no signature: it is trusted because we asked Duitku's own host over HTTPS.
//   - Every call goes through the injected HttpFetch (createSafeFetch in production).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { GatewayError, type GatewayErrorCode, type GatewayErrorOptions, gatewayJson, isRetryLater } from "./gateway-error.ts";
import { type HttpFetch, type HttpResponse, stringField } from "./http.ts";
import { isMidtransOrderId, type MidtransStatus } from "./midtrans.ts";

export class DuitkuError extends GatewayError {
  constructor(code: GatewayErrorCode, message: string, options: GatewayErrorOptions = {}) {
    super(code, message, options);
    this.name = "DuitkuError";
  }
}

/** The Duitku hosts of each environment, fixed here like Midtrans' (MIDTRANS_ENDPOINTS). */
export const DUITKU_ENDPOINTS = {
  sandbox: { createBaseUrl: "https://api-sandbox.duitku.com", payBaseUrl: "https://app-sandbox.duitku.com", statusBaseUrl: "https://sandbox.duitku.com" },
  production: { createBaseUrl: "https://api-prod.duitku.com", payBaseUrl: "https://app-prod.duitku.com", statusBaseUrl: "https://passport.duitku.com" },
} as const satisfies Readonly<Record<"sandbox" | "production", { readonly createBaseUrl: string; readonly payBaseUrl: string; readonly statusBaseUrl: string }>>;

export interface DuitkuCredentials {
  readonly merchantCode: string;
  readonly apiKey: string;
}

export interface DuitkuConfig extends DuitkuCredentials {
  readonly createBaseUrl: string;
  /** Where the buyer pays: the only host a payment address may have. */
  readonly payBaseUrl: string;
  readonly statusBaseUrl: string;
  readonly fetch: HttpFetch;
}

export interface DuitkuInvoiceInput {
  /** `{orders.public_id}-{n}`, new for every attempt. */
  readonly merchantOrderId: string;
  /** Integer IDR. */
  readonly amountIdr: number;
  readonly expiryMinutes: number;
  readonly productName: string;
  readonly customer: { readonly name: string; readonly email: string; readonly phone: string };
  readonly callbackUrl: string;
  /** Where Duitku sends the buyer when done (the order status page). */
  readonly returnUrl: string;
}

export interface DuitkuInvoice {
  readonly reference: string;
  readonly paymentUrl: string;
}

/** The sealed secret duitku.<environment>.credentials (db SECRET_NAMES), "<merchant code>:<API key>"; undefined when it is not one. */
export function parseDuitkuCredentials(secret: string): DuitkuCredentials | undefined {
  const [, merchantCode, apiKey] = /^([^:]+):(.+)$/.exec(secret) ?? [];
  return merchantCode === undefined || apiKey === undefined ? undefined : { merchantCode, apiKey };
}
export const duitkuCredentialsSecret = (c: DuitkuCredentials): string => `${c.merchantCode}:${c.apiKey}`;

const hmac = (apiKey: string, text: string): Buffer => createHmac("sha256", apiKey).update(text).digest();
const fail = (code: GatewayErrorCode, message: string, options: GatewayErrorOptions): DuitkuError => new DuitkuError(code, message, options);

async function post(cfg: DuitkuConfig, url: string, headers: Record<string, string>, body: string): Promise<HttpResponse> {
  try {
    return await cfg.fetch(url, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...headers }, body });
  } catch (error) {
    throw new DuitkuError("unavailable", "Duitku could not be reached", { retryable: true, cause: error });
  }
}

function failure(response: HttpResponse, body: Record<string, unknown>, what: string): DuitkuError {
  const message = stringField(body, "Message") ?? stringField(body, "message") ?? stringField(body, "statusMessage");
  const messages = message === undefined ? [] : [message];
  if (response.status === 401) return new DuitkuError("unauthorized", `${what}: merchant code or key refused`, { messages });
  if (isRetryLater(response.status)) return new DuitkuError("unavailable", `${what}: Duitku error ${String(response.status)}`, { retryable: true, messages });
  return new DuitkuError("rejected", `${what}: rejected (${String(response.status)})`, { messages });
}

/** The buyer is sent there, so it must be the payment page on Duitku's own host, exactly as documented. */
function isPaymentUrl(raw: string, payBaseUrl: string): boolean {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  return url.origin === payBaseUrl && url.username === "" && url.password === "" && url.pathname === "/redirect_checkout" && /^\?reference=[A-Za-z0-9-]{1,64}$/.test(url.search) && url.hash === "";
}

/** POST /api/merchant/createInvoice. A 4xx is a definite refusal; a timeout or a 5xx may stand for a real invoice. */
export async function createDuitkuInvoice(cfg: DuitkuConfig, input: DuitkuInvoiceInput, now: Date = new Date()): Promise<DuitkuInvoice> {
  if (!isMidtransOrderId(input.merchantOrderId)) throw new RangeError("merchantOrderId has an invalid format");
  if (!Number.isSafeInteger(input.amountIdr) || input.amountIdr <= 0) throw new RangeError("amountIdr must be a positive safe integer");
  if (!Number.isInteger(input.expiryMinutes) || input.expiryMinutes < 1) throw new RangeError("expiryMinutes must be a positive integer");
  const product = input.productName.slice(0, 50);
  const body = JSON.stringify({
    paymentAmount: input.amountIdr,
    merchantOrderId: input.merchantOrderId,
    productDetails: input.productName.slice(0, 255),
    email: input.customer.email,
    phoneNumber: input.customer.phone,
    customerVaName: input.customer.name.slice(0, 20),
    itemDetails: [{ name: product, price: input.amountIdr, quantity: 1 }],
    callbackUrl: input.callbackUrl,
    returnUrl: input.returnUrl,
    expiryPeriod: input.expiryMinutes,
  });
  const timestamp = String(now.getTime());
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const response = await post(
    cfg,
    `${cfg.createBaseUrl}/api/merchant/createInvoice`,
    {
      "x-duitku-merchantcode": cfg.merchantCode,
      "x-duitku-timestamp": timestamp,
      "x-duitku-signature": hmac(cfg.apiKey, cfg.merchantCode + timestamp + bodyHash).toString("hex"),
      "x-duitku-signature-version": "2",
    },
    body,
  );
  const json = await gatewayJson("Duitku", response, fail);
  if (response.status !== 200 && response.status !== 201) throw failure(response, json, "create invoice");
  const reference = stringField(json, "reference");
  const paymentUrl = stringField(json, "paymentUrl");
  if (stringField(json, "statusCode") !== "00" || reference === undefined || paymentUrl === undefined || !isPaymentUrl(paymentUrl, cfg.payBaseUrl)) {
    throw new DuitkuError("bad_response", "create invoice: status 00, a reference or a payment address on Duitku's host is missing");
  }
  return { reference, paymentUrl };
}

/** An amount as Duitku writes it: a number, "50000" or "50000.00" (any number of decimals). */
function amountOf(value: unknown): { readonly whole: string; readonly cents: boolean } | undefined {
  const text = typeof value === "number" ? String(value) : value;
  const m = typeof text === "string" ? /^(\d{1,15})(?:\.(\d+))?$/.exec(text) : null;
  return m?.[1] === undefined ? undefined : { whole: m[1], cents: Number(m[2] ?? 0) > 0 };
}

/** 02 covers cancelled, failed and expired alike; for an order each means "this attempt will not be paid". */
const TRANSACTION_STATUS: Readonly<Record<string, string>> = { "00": "settlement", "01": "pending", "02": "expire" };

/** POST /webapi/api/merchant/transactionStatus, the authoritative answer. Undefined when Duitku does not know the order (404). */
export async function getDuitkuStatus(cfg: DuitkuConfig, merchantOrderId: string): Promise<MidtransStatus | undefined> {
  if (!isMidtransOrderId(merchantOrderId)) throw new RangeError("merchantOrderId has an invalid format");
  const signature = hmac(cfg.apiKey, cfg.merchantCode + merchantOrderId).toString("hex");
  const response = await post(cfg, `${cfg.statusBaseUrl}/webapi/api/merchant/transactionStatus`, {}, JSON.stringify({ merchantCode: cfg.merchantCode, merchantOrderId, signature }));
  if (response.status === 404) return undefined;
  const json = await gatewayJson("Duitku", response, fail);
  if (response.status !== 200) throw failure(response, json, "status check");
  const code = stringField(json, "statusCode");
  const transactionStatus = code === undefined ? undefined : TRANSACTION_STATUS[code];
  const amount = amountOf(json["amount"]);
  if (transactionStatus === undefined || (code === "00" && amount === undefined)) throw new DuitkuError("bad_response", "status check: a known statusCode, or the amount of a payment, is missing");
  if (stringField(json, "merchantOrderId") !== merchantOrderId) throw new DuitkuError("bad_response", "status check: the answer is for another order");
  const fee = amountOf(json["fee"]);
  return {
    orderId: merchantOrderId,
    // The paid predicate wants Midtrans' "200": here it says that Duitku answered 00 for this order.
    statusCode: code === "00" ? "200" : "201",
    // An amount with cents can never equal a rupiah price: kept, so it goes to review instead of being rounded into a match.
    // One that is not paid may come without an amount: then none is recorded.
    grossAmount: amount === undefined ? "" : amount.cents ? String(json["amount"]) : `${amount.whole}.00`,
    transactionStatus,
    fraudStatus: undefined,
    transactionId: stringField(json, "reference"),
    // The answer does not name the bank or wallet.
    paymentType: "duitku",
    // Duitku takes rupiah only, and says no currency.
    currency: "IDR",
    transactionTime: undefined,
    // Rounded up. Zero is "not told": no payment is free, and the report then says that the fee is missing.
    feeIdr: fee === undefined ? undefined : Number(fee.whole) + (fee.cents ? 1 : 0) || undefined,
  };
}

/** The signed fields of a callback, exactly as received (`amount` is never parsed and written again before the check). */
const SIGNED = ["merchantCode", "amount", "merchantOrderId", "reference", "paymentCode", "resultCode", "publisherOrderId"] as const;

export interface DuitkuCallback {
  readonly merchantOrderId: string;
  readonly reference: string;
  /** Duitku's code of the method the buyer chose, e.g. "BC" (BCA), "SP" (ShopeePay QRIS). */
  readonly paymentCode: string;
  readonly resultCode: string;
  readonly signature: string;
  /** The signed fields but the merchant code, for the inbox, never trusted. */
  readonly summary: Readonly<Record<string, string>>;
}

/** Parses an UNTRUSTED callback body (application/x-www-form-urlencoded). Undefined when a field it needs is missing. */
export function parseDuitkuCallback(body: string): (DuitkuCallback & { readonly signed: string }) | undefined {
  const form = new URLSearchParams(body);
  const field = (name: string): string => form.get(name) ?? "";
  const signature = field("signature");
  if (!/^[0-9a-f]{64}$/i.test(signature)) return undefined;
  if (["merchantCode", "amount", "merchantOrderId", "reference", "resultCode"].some((name) => field(name) === "")) return undefined;
  return {
    merchantOrderId: field("merchantOrderId"),
    reference: field("reference"),
    paymentCode: field("paymentCode"),
    resultCode: field("resultCode"),
    signature: signature.toLowerCase(),
    summary: Object.fromEntries(SIGNED.filter((name) => name !== "merchantCode").map((name) => [name, field(name).slice(0, 64)])),
    signed: SIGNED.map(field).join(""),
  };
}

/** Constant-time check of a callback's version 2 signature. */
export function verifyDuitkuCallback(callback: { readonly signed: string; readonly signature: string }, apiKey: string): boolean {
  return timingSafeEqual(Buffer.from(callback.signature, "hex"), hmac(apiKey, callback.signed));
}
