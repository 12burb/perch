ALTER TABLE "bot_runs" ADD COLUMN "message_id" uuid;--> statement-breakpoint
ALTER TABLE "usage_events" ADD COLUMN "owner_id" uuid;--> statement-breakpoint
ALTER TABLE "usage_events" ADD COLUMN "estimated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "coding_sessions" ADD COLUMN "review_pr_number" integer;--> statement-breakpoint
ALTER TABLE "coding_sessions" ADD COLUMN "review_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "coding_sessions" ADD COLUMN "stopped_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "coding_sessions" ADD CONSTRAINT "coding_sessions_review_connection_id_connections_id_fk" FOREIGN KEY ("review_connection_id") REFERENCES "public"."connections"("id") ON DELETE set null ON UPDATE no action;