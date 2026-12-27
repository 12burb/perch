import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { type BotRow, botsQuery, type Member, membersQuery } from "../lib/queries.ts";

/** Who an item can be for: somebody in the workspace, or a bot of it. */
export type Person = { type: "user" | "bot"; id: string; name: string; handle: string };

export function peopleOf(
  members: Pick<Member, "user_id" | "name" | "handle">[],
  bots: Pick<BotRow, "id" | "name" | "handle">[],
): Person[] {
  return [
    ...members.map(({ user_id: id, name, handle }) => ({
      type: "user" as const,
      id,
      name,
      handle,
    })),
    ...bots.map(({ id, name, handle }) => ({ type: "bot" as const, id, name, handle })),
  ];
}

export function usePeople(workspaceId: string): Person[] {
  const members = useQuery(membersQuery(workspaceId)).data;
  const bots = useQuery(botsQuery(workspaceId)).data;
  return useMemo(() => peopleOf(members ?? [], bots ?? []), [members, bots]);
}

/** The name of whoever an item is for, when they are still here. */
export function assigneeName(
  people: Person[],
  item: { assignee_type: string | null; assignee_id: string | null },
): string | undefined {
  return people.find((one) => one.type === item.assignee_type && one.id === item.assignee_id)?.name;
}
