-- By hand: the places deleted bots left behind in channels. Deleting a bot takes them with it from this
-- version on; these are the ones from before, which have no name and which nobody can take out.
DELETE FROM "channel_members"
WHERE "channel_members"."member_type" = 'bot'
  AND NOT EXISTS (SELECT 1 FROM "bots" WHERE "bots"."id" = "channel_members"."member_id");
