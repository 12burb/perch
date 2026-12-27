import { useQuery } from "@tanstack/react-query";
import { botsQuery, membersQuery } from "./queries.ts";

export type Named = { id: string; name: string };

/**
 * The people and bots of a workspace by the names they go by here. `nameOf` answers with the id, and
 * all of it, for somebody who has left or a bot that is not yours to see: ids made within a minute
 * begin alike, so a part of one would name the wrong person as easily as the right one.
 */
export function useWho(workspaceId: string) {
  const named = (id: string, name: string, handle: string) => ({
    id,
    name: `${name} (@${handle})`,
  });
  const people: Named[] = (useQuery(membersQuery(workspaceId)).data ?? []).map((one) =>
    named(one.user_id, one.name, one.handle),
  );
  const bots: Named[] = (useQuery(botsQuery(workspaceId)).data ?? []).map((one) =>
    named(one.id, one.name, one.handle),
  );
  const names = new Map([...people, ...bots].map((one) => [one.id, one.name]));
  return { people, bots, nameOf: (id: string) => names.get(id) ?? id };
}
