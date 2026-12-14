import { useCallback, useEffect, useState } from "react";
import type { Socket } from "socket.io-client";
import { ApiError, apiJson } from "../lib/api";
import {
  SocketEvents,
  type MemberJoinedPayload,
  type MemberLeftPayload,
  type MemberUpdatedPayload,
  type PresenceUpdatePayload,
  type UserActivityUpdatedPayload,
} from "../lib/socket";

export type MemberRole =
  | "OWNER"
  | "ADMIN"
  | "MODERATOR"
  | "ARCHITECT"
  | "DEVELOPER"
  | "OPERATOR"
  | "CLIENT"
  | "VIEWER"
  | "GUEST"
  | "MEMBER";

export type UserManualStatus = "ONLINE" | "IDLE" | "DND" | "INVISIBLE";

export type MemberRow = {
  id: string;
  userId: string;
  role: MemberRole;
  joinedAt: string;
  online: boolean;
  manualStatus?: UserManualStatus;
  user: {
    id: string;
    displayName: string;
    email: string;
    avatar: string | null;
    activityText: string | null;
    activityEmoji: string | null;
    createdAt: string;
  };
};

type MembersResponse = { members: MemberRow[] };

/**
 * Список участников активного сервера + live presence.
 *
 * Изменения отслеживаются через сокеты: `member:joined` / `member:left`
 * + `presence:update` (online/offline). Initial load — REST GET /members
 * с встроенным online-флагом из in-memory presence-tracker (`apps/server/presence.ts`).
 */
export function useMembers(serverId: string | null, socket: Socket | null) {
  const [members, setMembers] = useState<MemberRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    if (!serverId) {
      setMembers([]);
      return;
    }
    setLoading(true);
    try {
      const data = await apiJson<MembersResponse>(
        `/api/servers/${encodeURIComponent(serverId)}/members`,
      );
      setMembers(data.members);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Не удалось загрузить участников");
    } finally {
      setLoading(false);
    }
  }, [serverId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // socket: member:joined
  useEffect(() => {
    if (!socket || !serverId) return;
    const onJoined = (p: MemberJoinedPayload) => {
      if (p.serverId !== serverId) return;
      setMembers((prev) => {
        if (prev.some((m) => m.id === p.memberId)) return prev;
        const role: MemberRole =
          p.role === "OWNER" || p.role === "ADMIN" || p.role === "MODERATOR" ? (p.role as MemberRole) : "MEMBER";
        return [
          ...prev,
          {
            id: p.memberId,
            userId: p.userId,
            role,
            joinedAt: p.joinedAt,
            online: true, // user только что подключился — точно online
            user: {
              id: p.userId,
              displayName: p.displayName,
              email: "",
              avatar: p.avatar,
              activityText: null,
              activityEmoji: null,
              createdAt: p.joinedAt,
            },
          },
        ];
      });
    };
    socket.on(SocketEvents.MemberJoined, onJoined);
    return () => {
      socket.off(SocketEvents.MemberJoined, onJoined);
    };
  }, [socket, serverId]);

  // socket: member:left
  useEffect(() => {
    if (!socket || !serverId) return;
    const onLeft = (p: MemberLeftPayload) => {
      if (p.serverId !== serverId) return;
      setMembers((prev) => prev.filter((m) => m.id !== p.memberId));
    };
    socket.on(SocketEvents.MemberLeft, onLeft);
    return () => {
      socket.off(SocketEvents.MemberLeft, onLeft);
    };
  }, [socket, serverId]);

  // socket: member:updated (role change)
  useEffect(() => {
    if (!socket || !serverId) return;
    const onUpdated = (p: MemberUpdatedPayload) => {
      if (p.serverId !== serverId) return;
      const role: MemberRole =
        p.role === "OWNER" || p.role === "ADMIN" || p.role === "MODERATOR"
          ? (p.role as MemberRole)
          : "MEMBER";
      setMembers((prev) => prev.map((m) => (m.id === p.memberId ? { ...m, role } : m)));
    };
    socket.on(SocketEvents.MemberUpdated, onUpdated);
    return () => {
      socket.off(SocketEvents.MemberUpdated, onUpdated);
    };
  }, [socket, serverId]);

  const updateMemberRole = useCallback(
    async (
      memberUserId: string,
      newRole: Exclude<MemberRole, "OWNER">,
    ): Promise<boolean> => {
      if (!serverId) return false;
      setError(null);
      try {
        await apiJson(
          `/api/servers/${encodeURIComponent(serverId)}/members/${encodeURIComponent(memberUserId)}`,
          {
            method: "PATCH",
            body: JSON.stringify({ role: newRole }),
          },
        );
        // Socket emit придёт и обновит state — но добавим optimistic для UX
        setMembers((prev) =>
          prev.map((m) => (m.userId === memberUserId ? { ...m, role: newRole } : m)),
        );
        return true;
      } catch (e) {
        setError(e instanceof ApiError ? e.message : "Не удалось изменить роль");
        return false;
      }
    },
    [serverId],
  );

  // socket: presence:update
  useEffect(() => {
    if (!socket || !serverId) return;
    const onPresence = (p: PresenceUpdatePayload) => {
      setMembers((prev) => {
        if (!prev.some((m) => m.userId === p.userId)) return prev;
        return prev.map((m) => {
          if (m.userId !== p.userId) return m;
          // map socket status → MemberRow flags
          const online = p.status !== "offline";
          let manualStatus: UserManualStatus | undefined = m.manualStatus;
          if (p.status === "idle") manualStatus = "IDLE";
          else if (p.status === "dnd") manualStatus = "DND";
          else if (p.status === "online") manualStatus = "ONLINE";
          else if (p.status === "offline") manualStatus = "INVISIBLE";
          return { ...m, online, manualStatus };
        });
      });
    };
    socket.on(SocketEvents.PresenceUpdate, onPresence);
    return () => {
      socket.off(SocketEvents.PresenceUpdate, onPresence);
    };
  }, [socket, serverId]);

  // socket: user:activity:updated
  useEffect(() => {
    if (!socket || !serverId) return;
    const onActivity = (p: UserActivityUpdatedPayload) => {
      setMembers((prev) =>
        prev.map((m) =>
          m.userId === p.userId
            ? {
                ...m,
                user: {
                  ...m.user,
                  activityText: p.activityText,
                  activityEmoji: p.activityEmoji,
                },
              }
            : m,
        ),
      );
    };
    socket.on(SocketEvents.UserActivityUpdated, onActivity);
    return () => {
      socket.off(SocketEvents.UserActivityUpdated, onActivity);
    };
  }, [socket, serverId]);

  const removeMember = useCallback(async (member: MemberRow) => {
    if (!serverId) throw new Error("Сервер не выбран");
    const path = `/api/servers/${encodeURIComponent(serverId)}/members/${encodeURIComponent(member.userId)}`;
    try {
      const result = await apiJson<{ ok: boolean }>(
        `${path}?memberId=${encodeURIComponent(member.id)}`, { method: "DELETE" },
      );
      if (!result.ok) throw new Error();
      setMembers(prev => prev.filter(row => row.id !== member.id));
    } catch (e) {
      if (e instanceof ApiError && [403, 409].includes(e.status)) await reload();
      throw new Error(e instanceof ApiError && [400, 403, 409, 503].includes(e.status)
        ? e.message : "Не удалось подтвердить исключение. Обновите список участников");
    }
  }, [serverId, reload]);

  return { members, loading, error, reload, updateMemberRole, removeMember };
}
