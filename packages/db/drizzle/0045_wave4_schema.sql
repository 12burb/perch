CREATE TABLE "message_mentions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"message_id" uuid NOT NULL,
	"channel_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "inbox_items" DROP CONSTRAINT "inbox_items_kind_check";--> statement-breakpoint
ALTER TABLE "audit_log" ALTER COLUMN "workspace_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "message_mentions" ADD CONSTRAINT "message_mentions_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_mentions" ADD CONSTRAINT "message_mentions_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "message_mentions" ADD CONSTRAINT "message_mentions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "message_mentions_message_user_idx" ON "message_mentions" USING btree ("message_id","user_id");--> statement-breakpoint
CREATE INDEX "message_mentions_user_channel_idx" ON "message_mentions" USING btree ("user_id","channel_id","message_id");--> statement-breakpoint
ALTER TABLE "inbox_items" ADD CONSTRAINT "inbox_items_kind_check" CHECK ("inbox_items"."kind" in ('permission', 'preflight', 'pr', 'budget', 'bot_failure', 'connection', 'chain', 'intake', 'mention', 'reply'));--> statement-breakpoint
-- Written by hand from here on (ADR-0220). The mentions that are still unread, from the inbox, which has
-- a line for each. What was counted and is not there (a mention an edit or a bot had made) is not known.
INSERT INTO "message_mentions" ("id", "message_id", "channel_id", "user_id")
SELECT gen_random_uuid(), "messages"."id", "messages"."channel_id", "read_state"."user_id"
FROM "read_state"
JOIN "inbox_items" ON "inbox_items"."user_id" = "read_state"."user_id"
  AND "inbox_items"."kind" = 'mention' AND "inbox_items"."ref_type" = 'message'
JOIN "messages" ON "messages"."id"::text = "inbox_items"."ref_id"
  AND "messages"."channel_id" = "read_state"."channel_id"
WHERE "read_state"."mention_count" > 0
  AND "messages"."deleted_at" IS NULL
  AND ("read_state"."last_read_message_id" IS NULL
    OR "messages"."id" > "read_state"."last_read_message_id")
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- One name means one thing in a workspace: no person in it and no bot of it share a handle. People and
-- bots are in tables of their own, so no index says this; these triggers do, and refuse as an index
-- would. A pair that shares one already stays until either is changed. The lock makes two who take one
-- name at the same moment take turns. A restore puts rows back as they were, clashes included, and says
-- so with `perch.restoring`.
CREATE FUNCTION "perch_handle_taken"("workspace" uuid, "name" citext) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION USING ERRCODE = 'unique_violation', CONSTRAINT = 'workspace_handle_unique',
    MESSAGE = format('the handle %s is taken in workspace %s', "name", "workspace");
END $$;--> statement-breakpoint
CREATE FUNCTION "perch_bot_handle"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('perch.restoring', true) = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.handle = OLD.handle AND NEW.workspace_id = OLD.workspace_id THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('handle:' || NEW.workspace_id || ':' || lower(NEW.handle::text), 0));
  IF EXISTS (
    SELECT 1 FROM memberships JOIN users ON users.id = memberships.user_id
    WHERE memberships.workspace_id = NEW.workspace_id AND users.handle = NEW.handle
  ) THEN
    PERFORM perch_handle_taken(NEW.workspace_id, NEW.handle);
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION "perch_member_handle"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  wanted citext;
BEGIN
  IF current_setting('perch.restoring', true) = 'on' THEN RETURN NEW; END IF;
  -- The lock a new handle waits for, so the one read here is the one they join with.
  SELECT handle INTO wanted FROM users WHERE id = NEW.user_id FOR KEY SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended('handle:' || NEW.workspace_id || ':' || lower(wanted::text), 0));
  IF EXISTS (SELECT 1 FROM bots WHERE workspace_id = NEW.workspace_id AND handle = wanted) THEN
    PERFORM perch_handle_taken(NEW.workspace_id, wanted);
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE FUNCTION "perch_user_handle"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  place uuid;
BEGIN
  IF NEW.handle = OLD.handle OR current_setting('perch.restoring', true) = 'on' THEN
    RETURN NEW;
  END IF;
  FOR place IN SELECT workspace_id FROM memberships WHERE user_id = NEW.id ORDER BY workspace_id LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('handle:' || place || ':' || lower(NEW.handle::text), 0));
    IF EXISTS (SELECT 1 FROM bots WHERE workspace_id = place AND handle = NEW.handle) THEN
      PERFORM perch_handle_taken(place, NEW.handle);
    END IF;
  END LOOP;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER "bots_handle_free" BEFORE INSERT OR UPDATE OF "handle", "workspace_id" ON "bots"
  FOR EACH ROW EXECUTE FUNCTION "perch_bot_handle"();--> statement-breakpoint
CREATE TRIGGER "memberships_handle_free" BEFORE INSERT ON "memberships"
  FOR EACH ROW EXECUTE FUNCTION "perch_member_handle"();--> statement-breakpoint
CREATE TRIGGER "users_handle_free" BEFORE UPDATE OF "handle" ON "users"
  FOR EACH ROW EXECUTE FUNCTION "perch_user_handle"();--> statement-breakpoint
-- The places deleted bots left behind in channels. Deleting a bot takes them with it from this
-- version on; these are the ones from before, which have no name and which nobody can take out.
DELETE FROM "channel_members"
WHERE "channel_members"."member_type" = 'bot'
  AND NOT EXISTS (SELECT 1 FROM "bots" WHERE "bots"."id" = "channel_members"."member_id");
