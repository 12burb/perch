-- What a membership gave ends when it does (ADR-0199). From here on removing somebody clears it all in
-- one go; these are the people who left before that. Their places in the workspace's channels go, so a
-- new invite does not open every private room they used to be in, and so do the machines of their own
-- they had connected, with the tokens (cascade).
DELETE FROM "channel_members" USING "channels"
WHERE "channels"."id" = "channel_members"."channel_id"
  AND "channel_members"."member_type" = 'user'
  AND NOT EXISTS (
    SELECT 1 FROM "memberships"
    WHERE "memberships"."workspace_id" = "channels"."workspace_id"
      AND "memberships"."user_id" = "channel_members"."member_id"
  );--> statement-breakpoint
DELETE FROM "runners"
WHERE "runners"."workspace_id" IS NOT NULL
  AND "runners"."owner_user_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "memberships"
    WHERE "memberships"."workspace_id" = "runners"."workspace_id"
      AND "memberships"."user_id" = "runners"."owner_user_id"
  );--> statement-breakpoint
-- An unused invite older than the one its address joined with is of no use to anybody but somebody who
-- has been removed since. One made after that may be a real invitation back, so it stays.
DELETE FROM "invites" AS "spare" USING "invites" AS "used"
WHERE "spare"."workspace_id" = "used"."workspace_id"
  AND "spare"."email" = "used"."email"
  AND "spare"."accepted_at" IS NULL
  AND "used"."accepted_at" IS NOT NULL
  AND "spare"."created_at" <= "used"."accepted_at";--> statement-breakpoint
ALTER TABLE "invites" ADD COLUMN "invited_by" uuid;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
