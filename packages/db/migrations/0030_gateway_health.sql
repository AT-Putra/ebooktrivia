CREATE TABLE "gateway_health" (
	"gateway" text PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"streak" integer DEFAULT 0 NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gateway_health_gateway_check" CHECK ("gateway_health"."gateway" IN ('midtrans', 'duitku')),
	CONSTRAINT "gateway_health_status_check" CHECK ("gateway_health"."status" IN ('up', 'down')),
	CONSTRAINT "gateway_health_streak_check" CHECK ("gateway_health"."streak" >= 0)
);
