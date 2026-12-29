ALTER TABLE "landing_pages" DROP CONSTRAINT "landing_pages_gateway_check";--> statement-breakpoint
ALTER TABLE "midtrans_attempts" ADD COLUMN "gateway" text DEFAULT 'midtrans' NOT NULL;--> statement-breakpoint
ALTER TABLE "landing_pages" ADD CONSTRAINT "landing_pages_gateway_check" CHECK ("landing_pages"."gateway" IN ('midtrans', 'duitku'));--> statement-breakpoint
ALTER TABLE "midtrans_attempts" ADD CONSTRAINT "midtrans_attempts_gateway_name_check" CHECK ("midtrans_attempts"."gateway" IN ('midtrans', 'duitku'));