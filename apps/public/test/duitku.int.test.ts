// Duitku next to Midtrans: a landing page whose gateway is Duitku, and Duitku's callback, against PostgreSQL as public_rw and Valkey. The
// gateway's answers are written from its documentation (docs/spikes/duitku.md).
import { createHmac, createPrivateKey, createPublicKey } from "node:crypto";
import { duitkuCredentialsSecret, type HttpFetch } from "@ebooktrivia/adapters";
import type { SdkCheckoutResponse } from "@ebooktrivia/core/sdk-contract";
import { createSecretSealer } from "@ebooktrivia/crypto";
import { SECRET_NAMES } from "@ebooktrivia/db/secrets";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createDuitkuKeyCache } from "../src/lib/checkout/data.ts";
import { type CheckoutDeps, handleCheckout } from "../src/lib/checkout/handler.ts";
import { handleDuitkuCallback } from "../src/lib/webhooks/duitku.ts";
import type { MidtransWebhookDeps } from "../src/lib/webhooks/midtrans.ts";
import { apiRequest, attemptsOf, captureLog, checkoutBody, checkoutDeps, createShop, DOMAIN, freshIp, moRowsOf, one, opener, ordersOf, PRICE_IDR, publicSql, root, type Shop, uniquePhone, valkey, withSettings } from "./support.ts";

const CODE = "DS12345";
const KEY = "duitku-sandbox-key-0123456789";
// Sealed to the suite's own payment key, so one opener serves both gateways' keys.
const paymentPublicKey = createPublicKey(
  createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b656e04220420", "hex"), Buffer.from(inject("paymentPrivateKey"), "base64url")]), format: "der", type: "pkcs8" }),
)
  .export({ format: "der", type: "spki" })
  .subarray(-32);

async function savePayment(name: string, plaintext: string): Promise<void> {
  const s = createSecretSealer({ payment: paymentPublicKey }).sealSecret({ scope: "payment", name, adnetId: null, boundHost: null, plaintext });
  await root`
    INSERT INTO public.settings_secrets (id, scope, name, adnet_id, bound_host, ciphertext, nonce, sealed_dek, key_id, last4)
    VALUES (${s.id}, ${s.scope}, ${s.name}, ${s.adnetId}, ${s.boundHost}, ${s.ciphertext}, ${s.nonce}, ${s.sealedDek}, ${s.keyId}, ${s.last4})`;
}
// The database is shared with the other test files, which expect one payment secret.
afterAll(() => root`DELETE FROM public.settings_secrets WHERE name = ${SECRET_NAMES.duitkuCredentials("sandbox")}`);
beforeAll(() => savePayment(SECRET_NAMES.duitkuCredentials("sandbox"), duitkuCredentialsSecret({ merchantCode: CODE, apiKey: KEY })));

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
    const gateway = duitku([400, 500]);
    // Midtrans, which would take over, fails too.
    const deps = checkoutDeps({ opener, midtransFetch: (url, init) => (url.includes("midtrans") ? Promise.resolve(Response.json({}, { status: 503 })) : gateway.fetch(url, init)) });
    expect((await buy(deps, shop, phone)).status).toBe(502);
    expect((await buy(deps, shop, phone)).status).toBe(502);
    expect((await buy(deps, shop, phone)).status).toBe(200);
    const order = await one(ordersOf(shop));
    expect((await attemptsOf(order.id)).map((a) => [a.n, a.status, a.error])).toEqual([
      [1, "failed", "duitku:rejected"],
      [2, "requested", "snap:unavailable"],
      [3, "requested", "duitku:unavailable"],
      [4, "requested", "snap:unavailable"],
      [5, "created", null],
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

describe("one gateway in trouble (the other takes the same click)", () => {
  afterAll(() => root`DELETE FROM gateway_health`);
  /** Both gateways; `failing` answer 503, after a moment, as a gateway in trouble does. */
  const both = (...failing: ("midtrans" | "duitku")[]) => {
    const asked: string[] = [];
    const fetch: HttpFetch = (url, init) => {
      const name = url.includes("midtrans") ? "midtrans" : "duitku";
      asked.push(name);
      if (failing.includes(name)) return new Promise((resolve) => setTimeout(resolve, 300, Response.json({}, { status: 503 })));
      if (name === "duitku") return duitku().fetch(url, init);
      return Promise.resolve(Response.json({ token: "t", redirect_url: "https://app.sandbox.midtrans.com/snap/v4/redirection/3f0c0d3e-0000-4000-8000-000000000000" }, { status: 201 }));
    };
    return { asked, deps: checkoutDeps({ opener, midtransFetch: fetch }) };
  };
  const urlOf = async (response: Response): Promise<string> => ((await response.json()) as SdkCheckoutResponse).snap_redirect_url;
  const mark = (gateway: string, age: string, reachable = false) => root`
    INSERT INTO gateway_health (gateway, environment, status, reachable, checked_at) VALUES (${gateway}, 'sandbox', 'down', ${reachable}, now() - ${age}::interval)
    ON CONFLICT (gateway) DO UPDATE SET reachable = excluded.reachable, checked_at = excluded.checked_at`;

  it("sends the buyer to the other gateway without an error, on one order with both attempts, and one conversion", async () => {
    const shop = await createShop();
    const { asked, deps } = both("midtrans");
    const response = await buy(deps, shop);
    expect(response.status).toBe(200);
    expect(await urlOf(response)).toContain("app-sandbox.duitku.com");
    expect(asked).toEqual(["midtrans", "duitku"]);
    const order = await one(ordersOf(shop));
    expect(await root`SELECT n, gateway, status, error FROM midtrans_attempts WHERE order_id = ${order.id} ORDER BY n`).toEqual([
      { n: 1, gateway: "midtrans", status: "requested", error: "snap:unavailable" },
      { n: 2, gateway: "duitku", status: "created", error: null },
    ]);
    expect(await moRowsOf(order.id)).toHaveLength(1);
  });

  it("works from a Duitku page to Midtrans too, and says so only when both fail", async () => {
    const shop = await duitkuShop();
    const one_ = both("duitku");
    expect(await urlOf(await buy(one_.deps, shop))).toContain("app.sandbox.midtrans.com");
    expect(one_.asked).toEqual(["duitku", "midtrans"]);
    const none = both("duitku", "midtrans");
    expect((await buy(none.deps, shop)).status).toBe(502);
    expect(none.asked).toEqual(["duitku", "midtrans"]);
  });

  it("goes to the other gateway first while the page's own is known to be down; an old finding is ignored", async () => {
    const shop = await createShop();
    await mark("midtrans", "1 minute");
    const down = both();
    expect(await urlOf(await buy(down.deps, shop))).toContain("duitku.com");
    expect(down.asked).toEqual(["duitku"]);
    await mark("midtrans", "11 minutes");
    const old = both();
    expect(await urlOf(await buy(old.deps, shop))).toContain("midtrans.com");
    expect(old.asked).toEqual(["midtrans"]);
  });

  it("sends a gateway that answers again one order in ten minutes, to find out whether creating works", async () => {
    const shop = await createShop();
    await root`UPDATE midtrans_attempts SET created_at = created_at - interval '1 hour' WHERE gateway = 'midtrans'`;
    await mark("midtrans", "1 minute", true);
    const trial = both("midtrans");
    expect(await urlOf(await buy(trial.deps, shop))).toContain("duitku.com");
    expect(trial.asked).toEqual(["midtrans", "duitku"]);
    const next = both("midtrans");
    expect(await urlOf(await buy(next.deps, shop))).toContain("duitku.com");
    expect(next.asked).toEqual(["duitku"]);
  });

  it("never makes a second order of one click, also at the attempt limit", async () => {
    const shop = await createShop();
    await root`DELETE FROM gateway_health`;
    const phone = uniquePhone();
    const broken = both("midtrans", "duitku");
    for (let i = 0; i < 2; i++) expect((await buy(broken.deps, shop, phone)).status).toBe(502);
    const order = await one(ordersOf(shop));
    expect(order.snap_attempt_count).toBe(4);
    // Attempt 5 fails; the same click goes on with attempt 6 of the same order.
    expect((await buy(both("midtrans").deps, shop, phone)).status).toBe(200);
    expect((await ordersOf(shop)).map((o) => [o.id, o.snap_attempt_count])).toEqual([[order.id, 6]]);
    expect(await moRowsOf(order.id)).toHaveLength(1);
  });

  it("starts no payment at the other gateway when too little of the landing page's time is left", async () => {
    const shop = await createShop();
    const { asked, deps } = both("midtrans");
    expect((await buy({ ...deps, lastStartMs: 100 }, shop)).status).toBe(502);
    expect(asked).toEqual(["midtrans"]);
  });

  it("goes on without the health table: it is advice", async () => {
    const shop = await createShop();
    await root`REVOKE SELECT ON gateway_health FROM public_rw`;
    try {
      const { asked, deps } = both();
      expect((await buy(deps, shop)).status).toBe(200);
      expect(asked).toEqual(["midtrans"]);
      expect(deps.logs.lines.some((l) => l.includes("checkout.gateway_health_unreadable"))).toBe(true);
    } finally {
      await root`GRANT SELECT ON gateway_health TO public_rw`;
    }
  });

  it("gives two simultaneous clicks of one buyer the same payment page, and does not ask the failed gateway again", async () => {
    const shop = await createShop();
    await root`DELETE FROM gateway_health`;
    const phone = uniquePhone();
    const { asked, deps } = both("midtrans");
    const urls = await Promise.all((await Promise.all([buy(deps, shop, phone), buy(deps, shop, phone)])).map(urlOf));
    expect(new Set(urls).size).toBe(1);
    expect(asked).toEqual(["midtrans", "duitku"]);
    expect(await ordersOf(shop)).toHaveLength(1);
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
