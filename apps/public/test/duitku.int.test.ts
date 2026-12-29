// Duitku next to Midtrans: a landing page whose gateway is Duitku, and Duitku's callback, against PostgreSQL as public_rw and Valkey. The
// gateway's answers are written from its documentation (docs/spikes/duitku.md).
import { createHmac } from "node:crypto";
import { duitkuCredentialsSecret, type HttpFetch } from "@ebooktrivia/adapters";
import type { SdkCheckoutResponse } from "@ebooktrivia/core/sdk-contract";
import { createSecretOpener, createSecretSealer, generateScopeKeyPair } from "@ebooktrivia/crypto";
import { SECRET_NAMES } from "@ebooktrivia/db/secrets";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDuitkuKeyCache } from "../src/lib/checkout/data.ts";
import { type CheckoutDeps, handleCheckout } from "../src/lib/checkout/handler.ts";
import { handleDuitkuCallback } from "../src/lib/webhooks/duitku.ts";
import type { MidtransWebhookDeps } from "../src/lib/webhooks/midtrans.ts";
import { apiRequest, attemptsOf, captureLog, checkoutBody, checkoutDeps, createShop, DOMAIN, freshIp, moRowsOf, one, ordersOf, PRICE_IDR, publicSql, root, type Shop, uniquePhone, valkey, withSettings } from "./support.ts";

const CODE = "DS12345";
const KEY = "duitku-sandbox-key-0123456789";
const keys = generateScopeKeyPair();
const opener = createSecretOpener({ payment: keys.privateKey });

async function saveCredentials(environment: "sandbox" | "production", plaintext: string): Promise<void> {
  const s = createSecretSealer({ payment: keys.publicKey }).sealSecret({ scope: "payment", name: SECRET_NAMES.duitkuCredentials(environment), adnetId: null, boundHost: null, plaintext });
  await root`
    INSERT INTO public.settings_secrets (id, scope, name, adnet_id, bound_host, ciphertext, nonce, sealed_dek, key_id, last4)
    VALUES (${s.id}, ${s.scope}, ${s.name}, ${s.adnetId}, ${s.boundHost}, ${s.ciphertext}, ${s.nonce}, ${s.sealedDek}, ${s.keyId}, ${s.last4})`;
}
// The database is shared with the other test files, which expect one payment secret.
afterAll(() => root`DELETE FROM public.settings_secrets WHERE name = ${SECRET_NAMES.duitkuCredentials("sandbox")}`);
beforeAll(() => saveCredentials("sandbox", duitkuCredentialsSecret({ merchantCode: CODE, apiKey: KEY })));

interface Call {
  readonly url: string;
  readonly body: Record<string, unknown>;
}
/** Duitku's create call; `answers` are the statuses of the next calls (200 when empty). */
function duitku(answers: number[] = []): { fetch: HttpFetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ url, body });
      const status = answers.shift() ?? 200;
      const reference = `DS${String(body["merchantOrderId"]).slice(-12)}`;
      return Promise.resolve(Response.json(status === 200 ? { reference, paymentUrl: `https://app-sandbox.duitku.com/redirect_checkout?reference=${reference}`, statusCode: "00" } : { Message: "no" }, { status }));
    },
  };
}
async function duitkuShop(): Promise<Shop> {
  const shop = await createShop();
  await root`UPDATE landing_pages SET gateway = 'duitku' WHERE id = ${shop.landingPageId}`;
  return shop;
}
const buy = async (deps: CheckoutDeps, shop: Shop, phone = uniquePhone()): Promise<Response> =>
  handleCheckout(deps, apiRequest(`/api/v1/checkout/${shop.lpKey}`, await checkoutBody(shop, { phone }), { origin: shop.origin }), shop.lpKey);

describe("a landing page on Duitku", () => {
  it("creates the invoice at Duitku with the catalog price and sends the buyer to its payment page; Midtrans is not asked", async () => {
    const shop = await duitkuShop();
    const gateway = duitku();
    const deps = checkoutDeps({ opener, midtransFetch: gateway.fetch });
    const phone = uniquePhone();
    const response = await buy(deps, shop, phone);
    expect(response.status).toBe(200);
    const body = (await response.json()) as SdkCheckoutResponse;
    const order = await one(ordersOf(shop));
    const publicId = order.public_id;
    expect(gateway.calls.map((c) => c.url)).toEqual(["https://api-sandbox.duitku.com/api/merchant/createInvoice"]);
    expect(gateway.calls[0]?.body).toMatchObject({
      paymentAmount: PRICE_IDR,
      merchantOrderId: `${publicId}-1`,
      phoneNumber: phone.replace("+62", "0"),
      callbackUrl: `https://api.${DOMAIN}/api/v1/webhooks/duitku`,
      returnUrl: `https://order.${DOMAIN}/${publicId}`,
    });
    expect(body.snap_redirect_url).toMatch(/^https:\/\/app-sandbox\.duitku\.com\/redirect_checkout\?reference=DS/);
    expect(await root`SELECT gateway, status, redirect_url, snap_token FROM midtrans_attempts WHERE midtrans_order_id = ${`${publicId}-1`}`).toEqual([
      { gateway: "duitku", status: "created", redirect_url: body.snap_redirect_url, snap_token: body.snap_redirect_url.split("=")[1] },
    ]);
    expect(await moRowsOf(order.id)).toHaveLength(1);
    expect(deps.logs.lines.join("\n")).not.toContain(KEY);

    // The same buyer again gets the same page, without a second invoice.
    expect(((await (await buy(deps, shop, phone)).json()) as SdkCheckoutResponse).snap_redirect_url).toBe(body.snap_redirect_url);
    expect(gateway.calls).toHaveLength(1);
  });

  it("does not need a Midtrans method to be enabled", async () => {
    const shop = await duitkuShop();
    await withSettings({ "midtrans.enabled_methods": [] }, async () => {
      expect((await buy(checkoutDeps({ opener, midtransFetch: duitku().fetch }), shop)).status).toBe(200);
    });
  });

  it("keeps a refused and an unknown outcome apart, and the buyer's next try is a new attempt", async () => {
    const shop = await duitkuShop();
    const phone = uniquePhone();
    const deps = checkoutDeps({ opener, midtransFetch: duitku([400, 500]).fetch });
    expect((await buy(deps, shop, phone)).status).toBe(502);
    expect((await buy(deps, shop, phone)).status).toBe(502);
    expect((await buy(deps, shop, phone)).status).toBe(200);
    const order = await one(ordersOf(shop));
    expect((await attemptsOf(order.id)).map((a) => [a.n, a.status, a.error])).toEqual([
      [1, "failed", "duitku:rejected"],
      [2, "requested", "duitku:unavailable"],
      [3, "created", null],
    ]);
  });

  it("takes no order while this environment has no Duitku key, and development mode never asks for the production one", async () => {
    const shop = await duitkuShop();
    const gateway = duitku();
    await withSettings({ "midtrans.environment": "production" }, async () => {
      expect((await buy(checkoutDeps({ opener, midtransFetch: gateway.fetch }), shop)).status).toBe(503);
      expect(gateway.calls).toHaveLength(0);
      expect(await ordersOf(shop)).toHaveLength(0);
      expect((await buy(checkoutDeps({ opener, midtransFetch: gateway.fetch, mode: "development" }), shop)).status).toBe(200);
      expect(gateway.calls[0]?.url).toContain("api-sandbox.duitku.com");
    });
  });
});

describe("the callback", () => {
  const deps = (over: Partial<MidtransWebhookDeps> = {}): MidtransWebhookDeps => ({ sql: publicSql, valkey, opener, serverKey: createDuitkuKeyCache("production"), log: captureLog().log, ...over });
  const fields = (orderId: string, resultCode = "00") => ({ merchantCode: CODE, amount: "49000", merchantOrderId: orderId, reference: "DS1", paymentCode: "BC", resultCode, publisherOrderId: "P1" });
  const callback = (orderId: string, over: { resultCode?: string; key?: string; tamper?: Record<string, string> } = {}): Request => {
    const f = fields(orderId, over.resultCode);
    const signature = createHmac("sha256", over.key ?? KEY).update(Object.values(f).join("")).digest("hex");
    return new Request(`https://api.${DOMAIN}/api/v1/webhooks/duitku`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": freshIp() },
      body: new URLSearchParams({ ...f, productDetail: "Ebook", signature, ...over.tamper }).toString(),
    });
  };
  const inbox = (orderId: string) => root`
    SELECT n.transaction_status, n.status_code, n.raw ->> 'paymentCode' AS method, x.topic FROM payment_notifications n JOIN outbox x ON x.id = n.outbox_id WHERE n.midtrans_order_id = ${orderId} ORDER BY n.received_at`;

  it("stores a signed callback once and queues the status check", async () => {
    const id = `cb${String(Date.now())}-1`;
    expect((await handleDuitkuCallback(deps(), callback(id))).status).toBe(200);
    expect((await handleDuitkuCallback(deps(), callback(id))).status).toBe(200);
    expect(await inbox(id)).toEqual([{ transaction_status: "settlement", status_code: "00", method: "BC", topic: "payment.notification" }]);
    expect((await handleDuitkuCallback(deps(), callback(id, { resultCode: "01" }))).status).toBe(200);
    expect((await inbox(id)).map((r) => (r as { transaction_status: string }).transaction_status)).toEqual(["settlement", "failure"]);
  });

  it("refuses a forged or changed callback and stores nothing", async () => {
    const id = `forged${String(Date.now())}-1`;
    expect((await handleDuitkuCallback(deps(), callback(id, { key: "another key" }))).status).toBe(401);
    expect((await handleDuitkuCallback(deps(), callback(id, { resultCode: "01", tamper: { resultCode: "00" } }))).status).toBe(401);
    expect((await handleDuitkuCallback(deps(), callback(id, { tamper: { signature: "" } }))).status).toBe(400);
    expect((await handleDuitkuCallback(deps(), new Request("https://api.example.test/", { method: "POST", body: "x".repeat(17_000) }))).status).toBe(400);
    expect(await inbox(id)).toEqual([]);
  });

  it("answers 503, so Duitku sends it again, while there is no key for this environment", async () => {
    await withSettings({ "midtrans.environment": "production" }, async () => {
      expect((await handleDuitkuCallback(deps(), callback("later-1"))).status).toBe(503);
    });
  });
});
