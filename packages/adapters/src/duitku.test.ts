// The Duitku adapter against answers written from the official documentation (docs/spikes/duitku.md); nothing here is recorded from the
// sandbox yet.
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createDuitkuInvoice, DUITKU_ENDPOINTS, type DuitkuConfig, duitkuCredentialsSecret, DuitkuError, getDuitkuStatus, parseDuitkuCallback, parseDuitkuCredentials, verifyDuitkuCallback } from "./duitku.ts";
import type { HttpRequestInit } from "./http.ts";
import { confirmSettlement } from "./midtrans.ts";
import { SafeFetchError } from "./safe-fetch.ts";

const KEY = "0123456789abcdef0123456789abcdef";
const CODE = "DS12345";
const ORDER = "abcdefghij0123456789-1";
const hmac = (text: string): string => createHmac("sha256", KEY).update(text).digest("hex");

interface Call {
  readonly url: string;
  readonly init: HttpRequestInit;
}
function gateway(status: number, body: unknown): { cfg: DuitkuConfig; calls: Call[] } {
  const calls: Call[] = [];
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    calls,
    cfg: {
      merchantCode: CODE,
      apiKey: KEY,
      ...DUITKU_ENDPOINTS.sandbox,
      fetch: (url, init) => {
        calls.push({ url, init });
        return Promise.resolve(new Response(text, { status }));
      },
    },
  };
}
const invoice = {
  merchantOrderId: ORDER,
  amountIdr: 49_000,
  expiryMinutes: 60,
  productName: "Ebook Diet 90 Hari",
  customer: { name: "Siti Rahmawati Kusumaningrum", email: "siti@example.test", phone: "+6281234567890" },
  callbackUrl: "https://api.example.test/api/v1/webhooks/duitku",
  returnUrl: "https://order.example.test/abcdefghij0123456789",
};
const created = { merchantCode: CODE, reference: "DS1234526ABC", paymentUrl: "https://app-sandbox.duitku.com/redirect_checkout?reference=DS1234526ABC", statusCode: "00", statusMessage: "SUCCESS" };
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  const error: unknown = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof DuitkuError)) throw new Error("expected a DuitkuError");
  return `${error.code}${error.retryable ? " retry" : ""}`;
};

describe("createDuitkuInvoice", () => {
  it("signs the exact body it sends (version 2) and returns the payment page", async () => {
    const { cfg, calls } = gateway(200, created);
    const now = new Date("2026-12-29T10:00:00.123Z");
    expect(await createDuitkuInvoice(cfg, invoice, now)).toEqual({ reference: created.reference, paymentUrl: created.paymentUrl });
    const [call] = calls;
    expect(call?.url).toBe("https://api-sandbox.duitku.com/api/merchant/createInvoice");
    const sent = String(call?.init.body);
    expect(call?.init.headers).toMatchObject({
      "x-duitku-merchantcode": CODE,
      "x-duitku-timestamp": "1798538400123",
      "x-duitku-signature-version": "2",
      "x-duitku-signature": hmac(`${CODE}1798538400123${createHash("sha256").update(sent).digest("hex")}`),
    });
    expect(JSON.parse(sent)).toMatchObject({ paymentAmount: 49_000, merchantOrderId: ORDER, expiryPeriod: 60, customerVaName: "Siti Rahmawati Kusum", itemDetails: [{ price: 49_000, quantity: 1 }], callbackUrl: invoice.callbackUrl, returnUrl: invoice.returnUrl });
    expect(sent).not.toContain(KEY);
  });

  it("never returns a payment page on another host or of another shape", async () => {
    for (const paymentUrl of [
      "https://app-prod.duitku.com/redirect_checkout?reference=DS1",
      "http://app-sandbox.duitku.com/redirect_checkout?reference=DS1",
      "https://app-sandbox.duitku.com.evil.test/redirect_checkout?reference=DS1",
      "https://user@app-sandbox.duitku.com/redirect_checkout?reference=DS1",
      "https://app-sandbox.duitku.com/redirect_checkout?reference=DS1&next=https://evil.test",
      "https://app-sandbox.duitku.com/redirect_checkout?reference=DS1#x",
      "https://app-sandbox.duitku.com/other?reference=DS1",
      "not a url",
    ]) {
      expect(await codeOf(createDuitkuInvoice(gateway(200, { ...created, paymentUrl }).cfg, invoice)), paymentUrl).toBe("bad_response");
    }
  });

  it("tells a definite refusal from an unknown outcome", async () => {
    expect(await codeOf(createDuitkuInvoice(gateway(400, { Message: "Minimum Payment 10000 IDR" }).cfg, invoice))).toBe("rejected");
    expect(await codeOf(createDuitkuInvoice(gateway(409, { Message: "Payment still in process" }).cfg, invoice))).toBe("rejected");
    expect(await codeOf(createDuitkuInvoice(gateway(401, { Message: "Wrong signature" }).cfg, invoice))).toBe("unauthorized");
    expect(await codeOf(createDuitkuInvoice(gateway(503, {}).cfg, invoice))).toBe("unavailable retry");
    expect(await codeOf(createDuitkuInvoice(gateway(502, "<html>").cfg, invoice))).toBe("bad_response retry");
    expect(await codeOf(createDuitkuInvoice(gateway(200, "[]").cfg, invoice))).toBe("bad_response");
    expect(await codeOf(createDuitkuInvoice(gateway(200, { ...created, statusCode: "01" }).cfg, invoice))).toBe("bad_response");
    const down = { ...gateway(200, created).cfg, fetch: () => Promise.reject(new SafeFetchError("timeout", "slow")) };
    expect(await codeOf(createDuitkuInvoice(down, invoice))).toBe("unavailable retry");
  });

  it("refuses an order id, an amount or an expiry it could not ask about again", async () => {
    const { cfg, calls } = gateway(200, created);
    for (const bad of [{ merchantOrderId: "a/b" }, { merchantOrderId: "x".repeat(51) }, { amountIdr: 0 }, { amountIdr: 1.5 }, { expiryMinutes: 0 }]) {
      await expect(createDuitkuInvoice(cfg, { ...invoice, ...bad })).rejects.toThrow(RangeError);
    }
    expect(calls).toHaveLength(0);
  });
});

describe("getDuitkuStatus", () => {
  const answer = { merchantOrderId: ORDER, reference: "DS1234526ABC", amount: "49000", fee: "350.00", statusCode: "00", statusMessage: "SUCCESS" };
  const expected = { midtransOrderId: ORDER, amountIdr: 49_000 };

  it("asks with a version 2 signature and answers in the shape the paid predicate reads", async () => {
    const { cfg, calls } = gateway(200, answer);
    const status = await getDuitkuStatus(cfg, ORDER);
    expect(calls[0]?.url).toBe("https://sandbox.duitku.com/webapi/api/merchant/transactionStatus");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ merchantCode: CODE, merchantOrderId: ORDER, signature: hmac(CODE + ORDER) });
    expect(status).toMatchObject({ transactionStatus: "settlement", grossAmount: "49000.00", currency: "IDR", transactionId: "DS1234526ABC", feeIdr: 350 });
    if (status === undefined) throw new Error("no status");
    expect(confirmSettlement(status, expected)).toEqual({ kind: "paid" });
  });

  it("never pays an order for another amount, for a pending or a failed payment", async () => {
    const verdict = async (over: object): Promise<unknown> => {
      const status = await getDuitkuStatus(gateway(200, { ...answer, ...over }).cfg, ORDER);
      return status === undefined ? undefined : confirmSettlement(status, expected);
    };
    expect(await verdict({ amount: 49_000 })).toEqual({ kind: "paid" });
    expect(await verdict({ amount: "49000.0000" })).toEqual({ kind: "paid" });
    expect(await verdict({ statusCode: "01", amount: undefined })).toEqual({ kind: "not_settled", transactionStatus: "pending" });
    expect(await verdict({ amount: "4900" })).toEqual({ kind: "review", reason: "amount_mismatch" });
    expect(await verdict({ amount: "49000.50" })).toEqual({ kind: "review", reason: "amount_mismatch" });
    expect(await verdict({ statusCode: "01" })).toEqual({ kind: "not_settled", transactionStatus: "pending" });
    expect(await verdict({ statusCode: "02" })).toEqual({ kind: "not_settled", transactionStatus: "expire" });
  });

  it("rounds the fee up to whole rupiah and leaves an absent or a zero one open", async () => {
    const fee = async (value: unknown) => (await getDuitkuStatus(gateway(200, { ...answer, fee: value }).cfg, ORDER))?.feeIdr;
    expect([await fee("350.01"), await fee(0), await fee(undefined), await fee("-5")]).toEqual([351, undefined, undefined, undefined]);
  });

  it("refuses an answer it cannot trust, and says when Duitku does not know the order", async () => {
    expect(await getDuitkuStatus(gateway(404, "").cfg, ORDER)).toBeUndefined();
    expect(await codeOf(getDuitkuStatus(gateway(200, { ...answer, merchantOrderId: "other-1" }).cfg, ORDER))).toBe("bad_response");
    expect(await codeOf(getDuitkuStatus(gateway(200, { ...answer, statusCode: "77" }).cfg, ORDER))).toBe("bad_response");
    expect(await codeOf(getDuitkuStatus(gateway(200, { ...answer, amount: "lots" }).cfg, ORDER))).toBe("bad_response");
    expect(await codeOf(getDuitkuStatus(gateway(200, { ...answer, amount: undefined }).cfg, ORDER))).toBe("bad_response");
    expect(await codeOf(getDuitkuStatus(gateway(500, {}).cfg, ORDER))).toBe("unavailable retry");
    await expect(getDuitkuStatus(gateway(200, answer).cfg, "../x")).rejects.toThrow(RangeError);
  });
});

describe("the stored credentials", () => {
  it("come back as saved, and anything else is refused", () => {
    expect(parseDuitkuCredentials(duitkuCredentialsSecret({ merchantCode: CODE, apiKey: KEY }))).toEqual({ merchantCode: CODE, apiKey: KEY });
    for (const bad of ["", "DS12345", ":key", "DS12345:"]) expect(parseDuitkuCredentials(bad), bad).toBeUndefined();
  });
});

describe("the callback", () => {
  const fields = { merchantCode: CODE, amount: "49000", merchantOrderId: ORDER, reference: "DS1234526ABC", paymentCode: "BC", resultCode: "00", publisherOrderId: "MGUHWKJX3M1KMSQN5" };
  const body = (over: Record<string, string> = {}, signature = hmac(`${CODE}49000${ORDER}DS1234526ABCBC00MGUHWKJX3M1KMSQN5`)): string =>
    new URLSearchParams({ ...fields, productDetail: "Ebook", signature, ...over }).toString();
  const accepted = (text: string): boolean => {
    const parsed = parseDuitkuCallback(text);
    return parsed !== undefined && verifyDuitkuCallback(parsed, KEY);
  };

  it("is accepted with a version 2 signature over all seven fields, the payment result included", () => {
    expect(accepted(body())).toBe(true);
    for (const over of [{ amount: "1" }, { resultCode: "01" }, { merchantOrderId: "other-1" }, { reference: "X" }, { paymentCode: "SP" }, { publisherOrderId: "Y" }, { merchantCode: "DS1" }]) {
      expect(accepted(body(over)), JSON.stringify(over)).toBe(false);
    }
  });

  it("refuses the older signature forms, a bad shape and missing fields", () => {
    expect(accepted(body({}, hmac(`${CODE}49000${ORDER}`)))).toBe(false);
    expect(parseDuitkuCallback(body({}, createHash("md5").update(`${CODE}49000${ORDER}${KEY}`).digest("hex")))).toBeUndefined();
    expect(parseDuitkuCallback(body({ merchantOrderId: "" }))).toBeUndefined();
    expect(parseDuitkuCallback("")).toBeUndefined();
  });

  it("keeps a short copy for operators, without the merchant code or the signature", () => {
    const parsed = parseDuitkuCallback(body({ reference: "R".repeat(100) }));
    expect(parsed?.summary).toEqual({ amount: "49000", merchantOrderId: ORDER, reference: "R".repeat(64), paymentCode: "BC", resultCode: "00", publisherOrderId: "MGUHWKJX3M1KMSQN5" });
  });
});
