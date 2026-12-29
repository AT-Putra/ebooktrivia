// The payment gateways a landing page can use (landing_pages.gateway) and an attempt was made at (midtrans_attempts.gateway).
export const PAYMENT_GATEWAYS = [
  { code: "midtrans", label: "Midtrans" },
  { code: "duitku", label: "Duitku" },
] as const;
export type PaymentGateway = (typeof PAYMENT_GATEWAYS)[number]["code"];

export const isPaymentGateway = (value: unknown): value is PaymentGateway => PAYMENT_GATEWAYS.some((g) => g.code === value);
export const gatewayLabel = (code: string): string => PAYMENT_GATEWAYS.find((g) => g.code === code)?.label ?? code;
