ALTER TABLE "bot_runs" ADD COLUMN "message_id" uuid;--> statement-breakpoint
ALTER TABLE "usage_events" ADD COLUMN "owner_id" uuid;--> statement-breakpoint
ALTER TABLE "usage_events" ADD COLUMN "estimated" boolean DEFAULT false NOT NULL;