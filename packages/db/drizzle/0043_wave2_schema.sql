ALTER TABLE "bots" ADD COLUMN "own_brain" jsonb;--> statement-breakpoint
ALTER TABLE "cycles" ADD COLUMN "closing" jsonb;--> statement-breakpoint
CREATE INDEX "audit_log_ts_idx" ON "audit_log" USING btree ("ts" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "messages_channel_id_idx" ON "messages" USING btree ("channel_id","id") WHERE "messages"."thread_root_id" is null;