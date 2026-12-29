// A Duitku payment through the worker: the notification and the nightly reconciliation ask Duitku, never Midtrans, and everything after
// the status check is the code Midtrans payments run through.
import { DUITKU_ENDPOINTS } from "@ebooktrivia/adapters";
import { afterAll, describe, expect, it } from "vitest";
import { inertFailpoint } from "../src/failpoint.ts";
import { createOutboxProcessor } from "../src/outbox-consumer.ts";
import { createPaymentNotificationConsumer, type DuitkuSource, type MidtransSource } from "../src/payments.ts";
import { reconcile } from "../src/reconciliation.ts";
import { first, sql } from "./support/db.ts";
import { alertsFor, createOrder, createShop, effectsOf, notification, type Order, PRICE_IDR, retireEffects, silentLog, WA_DELAY_MS, workerPool } from "./support/midtrans.ts";

const shop = await createShop();
const workerSql = workerPool(4);
afterAll(async () => {
  await retireEffects(shop);
  // The database is shared with the other test files, whose reconciliation knows Midtrans only.
  await sql`UPDATE midtrans_attempts SET gateway = 'midtrans' WHERE gateway = 'duitku'`;
});

const noMidtrans: MidtransSource = () => Promise.reject(new Error("Midtrans was asked"));
/** Duitku's status check, answering `status` for whatever order is asked. */
function duitku(status: Record<string, unknown>, asked: string[] = []): DuitkuSource {
  return () =>
    Promise.resolve({
      merchantCode: "DS1",
      apiKey: "k",
      ...DUITKU_ENDPOINTS.sandbox,
      fetch: (_url, init) => {
        const { merchantOrderId } = JSON.parse(String(init.body)) as { merchantOrderId: string };
        asked.push(merchantOrderId);
        return Promise.resolve(Response.json({ merchantOrderId, reference: `DS-${merchantOrderId}`, amount: String(PRICE_IDR), fee: "350.00", statusCode: "00", ...status }));
      },
    });
}
const unknownOrder: DuitkuSource = async (db) => ({ ...(await duitku({})(db)), fetch: () => Promise.resolve(new Response("", { status: 404 })) });
async function duitkuOrder(options: Parameters<typeof createOrder>[1] = {}): Promise<Order> {
  const order = await createOrder(shop, options);
  await sql`UPDATE midtrans_attempts SET gateway = 'duitku' WHERE order_id = ${order.id}`;
  return order;
}
const processed = async (order: Order, source: DuitkuSource, label = "settlement"): Promise<string> => {
  const consumer = createPaymentNotificationConsumer({ sql: workerSql, midtrans: noMidtrans, duitku: source, log: silentLog, waDelayMs: WA_DELAY_MS });
  return createOutboxProcessor(consumer, { sql: workerSql, failpoint: inertFailpoint, log: silentLog })({ id: await notification(order.midtransId(1), label) });
};
const statusOf = async (order: Order): Promise<string> => (await effectsOf(order.id)).status;

describe("a Duitku notification", () => {
  it("pays the order after Duitku's own status check, with every effect of a payment and Duitku's real fee", async () => {
    const order = await duitkuOrder();
    const asked: string[] = [];
    expect(await processed(order, duitku({}, asked))).toBe("processed");
    expect(asked).toEqual([order.midtransId(1)]);
    expect(await effectsOf(order.id)).toMatchObject({ status: "paid", deliveries: 2, mt: ["meta", "s2s", "tiktok"], order_paid_outbox: 1, paid_transitions: 1 });
    expect(await sql`SELECT gateway_txn_id, payment_type, transaction_status, fee_idr::integer AS fee, gross_amount_idr::integer AS gross FROM payments WHERE order_id = ${order.id}`).toEqual([
      { gateway_txn_id: `DS-${order.midtransId(1)}`, payment_type: "duitku", transaction_status: "settlement", fee: 350, gross: PRICE_IDR },
    ]);
  });

  it("is charged in the profit report with the fee Duitku reported, not with a Midtrans method's", async () => {
    const own = await createShop();
    const order = await createOrder(own);
    await sql`UPDATE midtrans_attempts SET gateway = 'duitku' WHERE order_id = ${order.id}`;
    await processed(order, duitku({ fee: "2145.20" }));
    await sql`SELECT public.refresh_report_rollups()`;
    expect(await sql`SELECT fee_idr::integer AS fee, fee_missing FROM report_orders_daily WHERE landing_page_id = ${own.landingPageId}`).toEqual([{ fee: 2146, fee_missing: 0 }]);
    await retireEffects(own);
  });

  it("never pays on the callback's word: another amount goes to review, a failed payment stays unpaid, a pending one is asked again", async () => {
    const wrong = await duitkuOrder();
    await processed(wrong, duitku({ amount: "1000" }));
    expect(await statusOf(wrong)).toBe("review");
    expect((await alertsFor(wrong.id)).length).toBeGreaterThan(0);
    const failed = await duitkuOrder();
    await processed(failed, duitku({ statusCode: "02" }));
    expect(await statusOf(failed)).toBe("expired");
    const pending = await duitkuOrder();
    await expect(processed(pending, duitku({ statusCode: "01" }))).rejects.toThrow(/still pending/);
    expect(await statusOf(pending)).toBe("pending");
  });
});

describe("an answer of Duitku we cannot use", () => {
  it("is told to the Owner at once: a paid buyer is waiting", async () => {
    const alerts = async (): Promise<number> => (await sql`SELECT 1 FROM alerts WHERE dedupe_key = 'payment_requery_misconfigured'`).length;
    for (const source of [duitku({ amount: "lots" }), unknownOrder]) {
      await sql`DELETE FROM alerts WHERE dedupe_key = 'payment_requery_misconfigured'`;
      await expect(processed(await duitkuOrder(), source)).rejects.toThrow(/re-query/);
      expect(await alerts()).toBe(1);
    }
    await sql`DELETE FROM alerts WHERE dedupe_key = 'payment_requery_misconfigured'`;
  });
});

describe("the nightly reconciliation", () => {
  it("finds a Duitku payment whose callback never came", async () => {
    const order = await duitkuOrder();
    const run = first(await sql<{ id: string }[]>`INSERT INTO payment_reconciliation_runs (run_date) VALUES ('2031-03-01') RETURNING id`);
    // Orders of other test files are Midtrans ones: an unknown transaction for them.
    const midtrans: MidtransSource = () =>
      Promise.resolve({ serverKey: "k", snapBaseUrl: "https://app.sandbox.midtrans.com", apiBaseUrl: "https://api.sandbox.midtrans.com", fetch: () => Promise.resolve(Response.json({ status_code: "404" }, { status: 404 })) });
    const mine = new Set([order.midtransId(1)]);
    const source: DuitkuSource = async (db) => {
      const config = await duitku({})(db);
      return { ...config, fetch: (url, init) => (mine.has((JSON.parse(String(init.body)) as { merchantOrderId: string }).merchantOrderId) ? config.fetch(url, init) : Promise.resolve(new Response("", { status: 404 }))) };
    };
    await reconcile({ sql: workerSql, midtrans, duitku: source, log: silentLog, waDelayMs: WA_DELAY_MS }, { id: run.id, runDate: "2031-03-01" });
    expect(await statusOf(order)).toBe("paid");
    expect(await sql`SELECT kind FROM payment_reconciliation_findings WHERE run_id = ${run.id} AND order_id = ${order.id}`).toEqual([{ kind: "settled_not_paid" }]);
  });

  it("checks every Midtrans order although Duitku has no key or keeps failing, then fails so that it is repeated", async () => {
    const failingDuitku: DuitkuSource = async (db) => ({ ...(await duitku({})(db)), fetch: () => Promise.resolve(Response.json({}, { status: 503 })) });
    const noKey: DuitkuSource = () => Promise.reject(new Error("the payment gateway key is unavailable (missing)"));
    for (const [i, [source, message]] of ([[noKey, /key is unavailable/], [failingDuitku, /stopped asking Duitku after 2/]] as const).entries()) {
      // Two Duitku orders first, a Midtrans order after them.
      for (let n = 0; n < 2; n++) await duitkuOrder();
      const late = await createOrder(shop);
      const asked: string[] = [];
      const midtrans: MidtransSource = () =>
        Promise.resolve({
          serverKey: "k",
          snapBaseUrl: "https://app.sandbox.midtrans.com",
          apiBaseUrl: "https://api.sandbox.midtrans.com",
          fetch: (url) => {
            asked.push(url);
            return Promise.resolve(Response.json({ status_code: "404" }, { status: 404 }));
          },
        });
      const day = `2031-04-0${String(i + 1)}`;
      const run = first(await sql<{ id: string }[]>`INSERT INTO payment_reconciliation_runs (run_date) VALUES (${day}) RETURNING id`);
      await expect(reconcile({ sql: workerSql, midtrans, duitku: source, log: silentLog, waDelayMs: WA_DELAY_MS, maxConsecutiveErrors: 2 }, { id: run.id, runDate: day })).rejects.toThrow(message);
      expect(asked.some((url) => url.includes(late.midtransId(1)))).toBe(true);
      expect(first(await sql<{ finished: boolean }[]>`SELECT finished_at IS NOT NULL AS finished FROM payment_reconciliation_runs WHERE id = ${run.id}`).finished).toBe(false);
    }
  });
});
