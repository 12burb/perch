ALTER TABLE "work_items" ADD COLUMN "uncommitted" jsonb;--> statement-breakpoint
-- One place in the queue for a branch (ADR-0202). Two presses at the same moment could give it two.
-- Before the unique index can exist the spare ones are taken out: the one that is landing is kept,
-- else the one that was there first.
UPDATE "merge_queue_entries" AS "spare"
SET "state" = 'cancelled', "finished_at" = now(), "updated_at" = now()
FROM "merge_queue_entries" AS "kept"
WHERE "spare"."project_id" = "kept"."project_id"
  AND "spare"."branch" = "kept"."branch"
  AND "spare"."state" IN ('waiting', 'landing')
  AND "kept"."state" IN ('waiting', 'landing')
  AND ("kept"."state", "kept"."position") < ("spare"."state", "spare"."position");--> statement-breakpoint
CREATE UNIQUE INDEX "merge_queue_branch_idx" ON "merge_queue_entries" USING btree ("project_id","branch") WHERE "merge_queue_entries"."state" in ('waiting', 'landing');
