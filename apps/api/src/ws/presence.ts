/**
 * Presence registry (spec §7.2): who is online or away in each workspace. Every connection says it for
 * itself, and a person is online while any of theirs is, away while none is, and offline once the last
 * has closed. Pure and in-process; the Redis bus adapter (Phase 5) shares it across nodes.
 */
export type PresenceStatus = "online" | "away";

/** A person's connections, and what each has said. */
type Connections = Map<string, PresenceStatus>;

export type PresenceChange = { userId: string; status: PresenceStatus | "offline" };

function statusOf(connections: Connections | undefined): PresenceChange["status"] {
  if (!connections || connections.size === 0) return "offline";
  return [...connections.values()].includes("online") ? "online" : "away";
}

export class PresenceRegistry {
  private readonly workspaces = new Map<string, Map<string, Connections>>();

  /** Records a connection's status in a workspace; returns the change to broadcast, if any. */
  set(
    workspaceId: string,
    userId: string,
    connectionId: string,
    status: PresenceStatus,
  ): PresenceChange | null {
    return this.change(workspaceId, userId, (connections) => {
      connections.set(connectionId, status);
    });
  }

  /** Drops a connection from a workspace; what the others say may be another thing than before. */
  leave(workspaceId: string, userId: string, connectionId: string): PresenceChange | null {
    return this.change(workspaceId, userId, (connections) => {
      connections.delete(connectionId);
    });
  }

  snapshot(workspaceId: string): Array<{ userId: string; status: PresenceStatus }> {
    return [...(this.workspaces.get(workspaceId) ?? [])].flatMap(([userId, connections]) => {
      const status = statusOf(connections);
      return status === "offline" ? [] : [{ userId, status }];
    });
  }

  private change(
    workspaceId: string,
    userId: string,
    make: (connections: Connections) => void,
  ): PresenceChange | null {
    const users = this.workspaces.get(workspaceId) ?? new Map<string, Connections>();
    const connections: Connections = users.get(userId) ?? new Map();
    const before = statusOf(connections);
    make(connections);
    if (connections.size > 0) users.set(userId, connections);
    else users.delete(userId);
    if (users.size > 0) this.workspaces.set(workspaceId, users);
    else this.workspaces.delete(workspaceId);
    const status = statusOf(connections);
    return status === before ? null : { userId, status };
  }
}
