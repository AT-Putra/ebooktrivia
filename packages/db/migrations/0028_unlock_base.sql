-- The unlock base (Owner decision 2026-12-29): when a program's dates were last extended and how many sets were open for the
-- player then, so the sets still locked are spread again from that day (core unlock.ts). Additive: both columns are NULL
-- until the next extension; the trigger that writes them is in sql/triggers.sql (programs_rebase_unlocks).
ALTER TABLE "player_programs" ADD COLUMN "unlock_base_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "player_programs" ADD COLUMN "unlock_base_count" integer;--> statement-breakpoint
ALTER TABLE "player_programs" ADD CONSTRAINT "player_programs_unlock_base_check" CHECK (("player_programs"."unlock_base_at" IS NULL) = ("player_programs"."unlock_base_count" IS NULL) AND coalesce("player_programs"."unlock_base_count", 0) >= 0);