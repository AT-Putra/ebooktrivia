// The two payment gateways behind one call: create a payment page for an attempt of an order. Which one an order uses is its landing
// page's choice (landing_pages.gateway); the environment (sandbox or production) is the deployment's, one for both.
import { createDuitkuInvoice, createSnapTransaction, DUITKU_ENDPOINTS, GatewayError, type HttpFetch, MIDTRANS_ENDPOINTS } from "@ebooktrivia/adapters";
import type { MidtransMethod, PaymentGateway } from "@ebooktrivia/core";
import type { SecretOpener } from "@ebooktrivia/crypto";
import type { Sql } from "../db.ts";
import { type CheckoutSettings, duitkuCredentials, midtransServerKey, SettingsUnavailable } from "./data.ts";

export interface PaymentRequest {
  /** `{orders.public_id}-{n}`. */
  readonly attemptId: string;
  readonly amountIdr: number;
  readonly expiryMinutes: number;
  /** The instant the expiry counts from. */
  readonly startTime: Date;
  readonly item: { readonly id: string; readonly name: string };
  readonly customer: { readonly name: string; readonly email: string; readonly phone: string };
  /** Where the gateway sends the buyer when done: the order page. */
  readonly returnUrl: string;
}

export interface PaymentPage {
  /** Snap's token or Duitku's reference. */
  readonly token: string;
  readonly redirectUrl: string;
}

export interface Gateway {
  readonly name: PaymentGateway;
  readonly create: (request: PaymentRequest) => Promise<PaymentPage>;
}

export interface GatewayDeps {
  readonly sql: Sql;
  readonly opener: SecretOpener;
  /** The strict safe-fetch both gateways are called with (runtime.ts; a stand-in for the sandbox in tests). */
  readonly midtransFetch: HttpFetch;
  readonly domain: string;
}

/** The gateway, ready to use. Throws SettingsUnavailable or ServerKeyUnavailable when this deployment is not set up for it. */
export async function openGateway(deps: GatewayDeps, settings: Pick<CheckoutSettings, "midtransEnvironment" | "enabledMethods">, name: PaymentGateway): Promise<Gateway> {
  const { midtransEnvironment: environment } = settings;
  const fetch = deps.midtransFetch;
  if (name === "duitku") {
    const credentials = await duitkuCredentials(deps.sql, deps.opener, environment);
    return {
      name,
      create: async (r) => {
        const invoice = await createDuitkuInvoice(
          { ...credentials, ...DUITKU_ENDPOINTS[environment], fetch },
          {
            merchantOrderId: r.attemptId,
            amountIdr: r.amountIdr,
            expiryMinutes: r.expiryMinutes,
            productName: r.item.name,
            // Duitku documents Indonesian numbers in the local form.
            customer: { ...r.customer, phone: r.customer.phone.replace(/^\+62/, "0") },
            callbackUrl: `https://api.${deps.domain}/api/v1/webhooks/duitku`,
            returnUrl: r.returnUrl,
          },
        );
        return { token: invoice.reference, redirectUrl: invoice.paymentUrl };
      },
    };
  }
  if (settings.enabledMethods.length === 0) throw new SettingsUnavailable("midtrans.enabled_methods");
  const serverKey = await midtransServerKey(deps.sql, deps.opener, environment);
  return {
    name,
    create: (r) =>
      createSnapTransaction(
        { serverKey, ...MIDTRANS_ENDPOINTS[environment], fetch },
        {
          midtransOrderId: r.attemptId,
          grossAmountIdr: r.amountIdr,
          expiryMinutes: r.expiryMinutes,
          // Midtrans counts the window from the buyer's method choice unless told: pin it to the instant snap_expires_at counts from.
          startTime: r.startTime,
          item: r.item,
          customer: { firstName: r.customer.name, email: r.customer.email, phone: r.customer.phone },
          finishUrl: r.returnUrl,
          enabledPayments: [...settings.enabledMethods] satisfies MidtransMethod[],
        },
      ),
  };
}

/**
 * True when the gateway certainly did not create the payment: it refused it (4xx, the key), or the request was never sent. A timeout, a
 * 5xx or an answer that fails our checks (bad JSON, a payment page on another host, even on a 2xx) may stand for a real one: its attempt
 * stays `requested` for reconciliation (US-021).
 */
export const definitelyNotCreated = (error: unknown): boolean =>
  error instanceof GatewayError ? error.code === "rejected" || error.code === "unauthorized" : error instanceof RangeError;
