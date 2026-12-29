import { PAYMENT_GATEWAYS, type PaymentGateway } from "@ebooktrivia/core";
import { Badge } from "@ebooktrivia/ui/components/badge";
import type { Sql } from "../../lib/db.ts";
import { formatWibStamp } from "../../lib/format.ts";

/** Whether new orders can be paid at the gateway, as the worker found it in the last minutes (apps/worker gateway-health.ts). */
export async function GatewayHealthBadge({ sql, gateway }: { sql: Sql; gateway: PaymentGateway }) {
  const [row] = await sql<{ status: string; changed_at: Date }[]>`
    SELECT status, changed_at FROM public.gateway_health WHERE gateway = ${gateway} AND checked_at > now() - interval '10 minutes'`;
  if (row === undefined) return <Badge variant="secondary">Not checked</Badge>;
  if (row.status === "up") return <Badge variant="success">Taking payments</Badge>;
  const other = PAYMENT_GATEWAYS.find((g) => g.code !== gateway)?.label ?? "";
  return (
    <>
      <Badge variant="destructive">Down</Badge>
      <span className="text-sm text-muted-foreground">{`Since ${formatWibStamp(row.changed_at)}. New orders go to ${other} if it is set up.`}</span>
    </>
  );
}
