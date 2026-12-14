import type { Server as SocketServer } from "socket.io";
import type { ActionItemType } from "@prisma/client";
import type { BotRoleValue } from "./ai/botRoles.js";
import type { GitHubExternalEvent } from "./lib/integrations/github.js";
import { db } from "./db.js";
import {
  canAccessRealtimeChannel,
  restrictedRealtimeRooms,
  serverRealtimeRoom,
} from "./lib/realtimeAccess.js";
import { stateForSocket, trackVoiceLeave } from "./voicePresence.js";

let io: SocketServer | null = null;

export function setSocketIO(server: SocketServer) {
  io = server;
}

async function reconcileServerSockets(serverId: string, targetUserId?: string): Promise<void> {
  if (!io) return;
  const sockets = await io
    .in(targetUserId ? `user:${targetUserId}` : serverRealtimeRoom(serverId, false))
    .fetchSockets();
  if (sockets.length === 0) return;

  const [server, channels] = await Promise.all([
    db.server.findUnique({ where: { id: serverId }, select: { mode: true } }),
    db.channel.findMany({
      where: { serverId },
      select: { id: true, internal: true },
    }),
  ]);
  if (!server) return;

  const userIds = Array.from(
    new Set(
      sockets
        .map((socket) => (socket.data as { userId?: string | null }).userId)
        .filter((userId): userId is string => Boolean(userId)),
    ),
  );
  const memberships = await db.member.findMany({
    where: { serverId, userId: { in: userIds } },
    select: { userId: true, role: true },
  });
  const membershipByUserId = new Map(
    memberships.map((membership) => [membership.userId, membership] as const),
  );

  const requestedThreadIds = Array.from(
    new Set(
      sockets.flatMap((socket) =>
        Array.from(socket.rooms)
          .filter((room) => room.startsWith("thread:"))
          .map((room) => room.slice("thread:".length)),
      ),
    ),
  );
  const threadRoots = requestedThreadIds.length > 0
    ? await db.message.findMany({
        where: { id: { in: requestedThreadIds }, channel: { serverId } },
        select: { id: true, channel: { select: { internal: true } } },
      })
    : [];
  const allChannelIds = new Set(channels.map((channel) => channel.id));
  const internalChannelIds = new Set(
    channels.filter((channel) => channel.internal).map((channel) => channel.id),
  );
  const allThreadIds = new Set(threadRoots.map((root) => root.id));
  const internalThreadIds = new Set(
    threadRoots.filter((root) => root.channel?.internal).map((root) => root.id),
  );

  for (const socket of sockets) {
    const userId = (socket.data as { userId?: string | null }).userId;
    const membership = userId ? membershipByUserId.get(userId) : undefined;
    const canAccessInternal = Boolean(
      membership && canAccessRealtimeChannel(server.mode, true, membership.role),
    );

    if (membership) await socket.join(serverRealtimeRoom(serverId, false));
    else await socket.leave(serverRealtimeRoom(serverId, false));
    if (canAccessInternal) await socket.join(serverRealtimeRoom(serverId, true));
    else await socket.leave(serverRealtimeRoom(serverId, true));

    const roomsToLeave = restrictedRealtimeRooms(
      socket.rooms,
      membership ? internalChannelIds : allChannelIds,
      membership ? internalThreadIds : allThreadIds,
    );
    await Promise.all(roomsToLeave.map((room) => socket.leave(room)));

    const voiceState = stateForSocket(socket.id);
    if (
      voiceState?.serverId === serverId &&
      (!membership || !canAccessRealtimeChannel(server.mode, voiceState.internal, membership.role))
    ) {
      trackVoiceLeave(socket.id);
    }
    socket.emit("channels:refresh", { serverId });
  }
}

export async function reconcileServerRealtimeAccess(serverId: string): Promise<void> {
  await reconcileServerSockets(serverId);
}

export async function reconcileUserServerRealtimeAccess(
  userId: string,
  serverId: string,
): Promise<void> {
  await reconcileServerSockets(serverId, userId);
}

/** Disconnect a revoked session via the configured adapter (cross-process requires a shared adapter). */
export function disconnectSession(sessionId: string): void {
  if (!io || !sessionId) return;
  io.in(`auth:session:${sessionId}`).disconnectSockets(true);
}

/**
 * v1.2.6 Platform Admin (trek P1) — принудительный disconnect всех
 * сокетов конкретного user'а. Используется при бане: ban-route ставит
 * bannedAt в БД (login/connect-gate начинают отбивать), плюс зовёт это
 * чтобы текущие открытые сокеты не висели «зомби» до ping-timeout'а.
 *
 * Возвращает количество отключённых сокетов.
 */
/** Disconnect every socket for an account through the configured adapter. */
export function disconnectUserSockets(userId: string): void {
  if (!io || !userId) return;
  io.in(`auth:user:${userId}`).disconnectSockets(true);
  io.in(`user:${userId}`).disconnectSockets(true);
}

export function disconnectUser(userId: string): number {
  if (!io) return 0;
  let count = 0;
  io.sockets.sockets.forEach((s) => {
    if ((s.data as { userId: string | null }).userId === userId) {
      s.disconnect(true);
      count += 1;
    }
  });
  return count;
}

/** Attachment в socket-payload — minimal subset для отображения. */
export type AttachmentPayload = {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  url: string;
  width: number | null;
  height: number | null;
  thumbnailUrl: string | null;
  position: number;
  /** v0.66: pre-computed audio waveform peaks (32..256 чисел 0..100).
   *  Null для non-audio + старых attachments — frontend fallback на
   *  linear progress bar. Передаётся в первом message:new emit'е,
   *  чтобы UI сразу рисовал waveform без reload. */
  waveformPeaks?: number[] | null;
};

/** Эмит нового сообщения в room `channel:${channelId}`. */
export function emitMessageOnChannel(
  channelId: string,
  payload: {
    messageId: string;
    content: string;
    channelId: string;
    userId: string;
    displayName: string;
    /** Аватар автора на момент отправки. Null если у user'а нет аватара. */
    avatar: string | null;
    /** True если автор — Bot shadow user (для UI badge). Default false. */
    isBot?: boolean;
    /** Taxonomy-роль бота (если isBot). Null для human users + system bot без Bot row. */
    botRole?: BotRoleValue | null;
    createdAt: string;
    attachments?: AttachmentPayload[];
    /** v1.7.0 — исчезающее сообщение: ISO момента авто-удаления, null = постоянное. */
    expiresAt?: string | null;
    /** Signed provider event normalized by the backend. */
    externalEvent?: GitHubExternalEvent | null;
  },
) {
  io?.to(`channel:${channelId}`).emit("message:new", payload);
}

/** Bot генерирует ответ — shimmer «{имя} собирает ответ» у всех в канале. v0.48 */
export function emitBotTyping(
  channelId: string,
  payload: {
    channelId: string;
    userId: string;
    displayName: string;
    botRole: BotRoleValue;
  },
) {
  io?.to(`channel:${channelId}`).emit("bot:typing", payload);
}

/** Эмит при создании канала в сервере. Подписанные на server room — обновят список каналов. */
/**
 * v1.2.25 — Custom emoji создан / удалён на сервере. Frontend
 * useServerEmojis hook listens и перечитывает map.
 */
export function emitEmojiCreated(
  serverId: string,
  payload: {
    serverId: string;
    id: string;
    shortcode: string;
    url: string;
    createdAt: string;
    uploader: { id: string; displayName: string } | null;
  },
) {
  io?.to(`server:${serverId}`).emit("emoji:created", payload);
}

export function emitEmojiDeleted(
  serverId: string,
  payload: { serverId: string; id: string },
) {
  io?.to(`server:${serverId}`).emit("emoji:deleted", payload);
}

export function emitChannelCreated(
  serverId: string,
  payload: {
    channelId: string;
    serverId: string;
    name: string;
    slug: string;
    type: "TEXT" | "VOICE" | "BROADCAST" | "EXECUTION";
    position: number;
    createdAt: string;
    internal: boolean;
    expiresAt?: string | null;
    /** v1.5.46 C1 — категория канала. null = uncategorized. */
    categoryId?: string | null;
  },
) {
  io?.to(serverRealtimeRoom(serverId, payload.internal)).emit("channel:created", payload);
}

/**
 * Эмит при удалении канала. Frontend должен убрать его из списка
 * и сбросить selectedChannelId если был активным.
 */
export function emitChannelDeleted(
  serverId: string,
  payload: { channelId: string; serverId: string; internal: boolean },
) {
  io?.to(serverRealtimeRoom(serverId, payload.internal)).emit("channel:deleted", payload);
}

/**
 * Эмит при обновлении channel-meta (rename / description change).
 * Frontend обновляет в местах: ChannelList, chat header, breadcrumb.
 * slug в payload включён но обычно неизменный (мы не меняем slug при rename).
 */
export function emitChannelUpdated(
  serverId: string,
  payload: {
    channelId: string;
    serverId: string;
    name: string;
    slug: string;
    type: "TEXT" | "VOICE" | "BROADCAST" | "EXECUTION";
    position: number;
    description: string | null;
    emoji: string | null;
    internal: boolean;
    expiresAt?: string | null;
    /** v1.7.0 — дефолтный TTL исчезающих сообщений канала (секунды; null = выкл). */
    messageTtlSeconds?: number | null;
    /** v1.5.46 C1 — категория канала. null = uncategorized.
     *  При смене categoryId frontend перемещает канал между группами. */
    categoryId?: string | null;
  },
  previousInternal = payload.internal,
) {
  io?.to(serverRealtimeRoom(serverId, payload.internal)).emit("channel:updated", payload);
  if (previousInternal !== payload.internal) {
    io?.to(serverRealtimeRoom(serverId, false)).emit("channels:refresh", { serverId });
  }
}

// ============================
// v1.5.46 C1 — Channel category events
// ============================

/** Минимальный shape category в socket payload'е (full DTO для UI). */
type ChannelCategoryEventPayload = {
  id: string;
  serverId: string;
  name: string;
  position: number;
  createdAt: string;
  updatedAt: string;
};

/** Новая категория создана. Frontend добавляет в server's ChannelList. */
export function emitCategoryCreated(
  serverId: string,
  payload: ChannelCategoryEventPayload,
) {
  io?.to(`server:${serverId}`).emit("category:created", payload);
}

/**
 * Категория переименована или position изменилась. Frontend обновляет
 * row, пересортирует если position сменился. Один event покрывает обе
 * мутации — frontend оптимистично mer'жит новые поля.
 */
export function emitCategoryUpdated(
  serverId: string,
  payload: ChannelCategoryEventPayload,
) {
  io?.to(`server:${serverId}`).emit("category:updated", payload);
}

/**
 * Категория удалена. Frontend убирает row + ожидает потока channel:updated
 * для каждого затронутого канала (categoryId перейдёт в null).
 */
export function emitCategoryDeleted(
  serverId: string,
  payload: { categoryId: string; serverId: string },
) {
  io?.to(`server:${serverId}`).emit("category:deleted", payload);
}

/**
 * v0.88 #23 phase 1a: эмит обновления shared voice notepad в room
 * `channel:${channelId}`. Other clients в комнате применяют content.
 */
export function emitVoiceNoteUpdated(
  channelId: string,
  payload: {
    channelId: string;
    content: string;
    version: number;
    lastEditorUserId: string | null;
    lastEditorDisplayName: string | null;
    updatedAt: string;
  },
) {
  io?.to(`channel:${channelId}`).emit("voice-note:updated", payload);
}

/** Эмит при вступлении нового члена в сервер. */
export function emitMemberJoined(
  serverId: string,
  payload: {
    memberId: string;
    userId: string;
    serverId: string;
    role: string;
    displayName: string;
    avatar: string | null;
    joinedAt: string;
  },
) {
  io?.to(`server:${serverId}`).emit("member:joined", payload);
}

/** Эмит при выходе члена из сервера. */
export function emitMemberLeft(
  serverId: string,
  payload: { memberId: string; userId: string; serverId: string },
  notifyRemovedUser = false,
) {
  const rooms = [`server:${serverId}`];
  if (notifyRemovedUser) rooms.push(`user:${payload.userId}`);
  io?.to(rooms).emit("member:left", payload);
}

/** Эмит при изменении роли участника. */
export function emitMemberUpdated(
  serverId: string,
  payload: {
    memberId: string;
    userId: string;
    serverId: string;
    role: string;
  },
) {
  io?.to(`server:${serverId}`).emit("member:updated", payload);
}

/** Сообщение отредактировано: frontend обновляет content + editedAt. */
export function emitMessageUpdated(
  channelId: string,
  payload: {
    messageId: string;
    channelId: string;
    content: string;
    editedAt: string;
  },
) {
  io?.to(`channel:${channelId}`).emit("message:updated", payload);
}

/** Soft-delete: frontend меняет render на placeholder. */
export function emitMessageDeleted(
  channelId: string,
  payload: { messageId: string; channelId: string; deletedAt: string },
) {
  io?.to(`channel:${channelId}`).emit("message:deleted", payload);
}

/** Pin: frontend добавляет в pinned-bar (если открыт) + помечает сообщение. */
export function emitMessagePinned(
  channelId: string,
  payload: { messageId: string; channelId: string; pinnedAt: string },
) {
  io?.to(`channel:${channelId}`).emit("message:pinned", payload);
}

/** Unpin: frontend убирает из pinned-bar + снимает помету. */
export function emitMessageUnpinned(
  channelId: string,
  payload: { messageId: string; channelId: string },
) {
  io?.to(`channel:${channelId}`).emit("message:unpinned", payload);
}

/**
 * Реакция добавлена. Payload содержит userId (кто) — клиент использует
 * для `mine: userId === currentUserId` агрегата.
 */
export function emitReactionAdded(
  channelId: string,
  payload: {
    messageId: string;
    channelId: string;
    emoji: string;
    userId: string;
  },
) {
  io?.to(`channel:${channelId}`).emit("reaction:added", payload);
}

/** Реакция снята. */
export function emitReactionRemoved(
  channelId: string,
  payload: {
    messageId: string;
    channelId: string;
    emoji: string;
    userId: string;
  },
) {
  io?.to(`channel:${channelId}`).emit("reaction:removed", payload);
}

export function emitActionItemCreated(
  channelId: string,
  payload: {
    id: string;
    title: string;
    type: ActionItemType;
    status: "OPEN" | "IN_PROGRESS" | "REVIEW" | "DONE";
    serverId: string;
    channelId: string;
    sourceMessageId: string;
    createdAt: string;
    updatedAt: string;
    dueAt: string | null;
    createdBy: {
      id: string;
      displayName: string;
      avatar: string | null;
    };
    assignee: {
      id: string;
      displayName: string;
      avatar: string | null;
    } | null;
    internal: boolean;
  },
) {
  // Эмитим в server-room тоже — чтобы Status Board (server-wide) получал
  // live-апдейты. Socket.io доставит once на сокет даже если он в обеих
  // комнатах. useMessages фильтрует по channelId, server board — нет.
  io
    ?.to(`channel:${channelId}`)
    .to(serverRealtimeRoom(payload.serverId, payload.internal))
    .emit("action:item:created", payload);
}

/**
 * Thread reply created — broadcast в room `thread:${rootId}` для всех клиентов
 * у которых открыт Thread panel этого root'а.
 */
export function emitThreadReplyNew(
  rootId: string,
  payload: {
    messageId: string;
    rootId: string;
    channelId: string;
    userId: string;
    displayName: string;
    avatar: string | null;
    content: string;
    isBot?: boolean;
    botRole?: BotRoleValue | null;
    createdAt: string;
    attachments?: AttachmentPayload[];
  },
) {
  io?.to(`thread:${rootId}`).emit("thread:reply:new", payload);
}

/**
 * Thread meta-update — emit'ит обновлённый счётчик reply'ев в channel-room
 * для всех клиентов в этом канале (не только тех у кого открыт thread panel).
 * Используется для UI badge «N replies» на root-сообщении в main feed.
 */
export function emitThreadMetaUpdate(
  channelId: string,
  payload: {
    rootId: string;
    channelId: string;
    replyCount: number;
    lastReplyAt: string;
  },
) {
  io?.to(`channel:${channelId}`).emit("thread:meta:update", payload);
}

export function emitActionItemUpdated(
  channelId: string,
  payload: {
    id: string;
    title: string;
    type: ActionItemType;
    status: "OPEN" | "IN_PROGRESS" | "REVIEW" | "DONE";
    serverId: string;
    channelId: string;
    sourceMessageId: string;
    createdAt: string;
    updatedAt: string;
    dueAt: string | null;
    createdBy: {
      id: string;
      displayName: string;
      avatar: string | null;
    };
    assignee: {
      id: string;
      displayName: string;
      avatar: string | null;
    } | null;
    internal: boolean;
  },
) {
  io
    ?.to(`channel:${channelId}`)
    .to(serverRealtimeRoom(payload.serverId, payload.internal))
    .emit("action:item:updated", payload);
}

export function emitMemoryUpdated(
  channelId: string | null,
  serverId?: string,
  workspace = false,
) {
  const payload = { channelId, serverId: serverId ?? null, workspace };
  if (channelId) {
    io?.to(`channel:${channelId}`).emit("memory:updated", payload);
  }
  if (workspace && serverId) {
    io?.to(`server:${serverId}`).emit("memory:updated", payload);
  }
}

/**
 * v0.54 drawer events: comment добавлен / удалён. Broadcast в channel+server
 * rooms — клиенты с открытым ActionItemDrawer обновят thread; чипы и
 * Status Board не используют это событие (ActionItemUpdated уже покрывает
 * top-level fields).
 */
export function emitActionItemCommentAdded(
  channelId: string,
  serverId: string,
  internal: boolean,
  payload: {
    id: string;
    actionItemId: string;
    serverId: string;
    channelId: string;
    content: string;
    createdAt: string;
    editedAt: string | null;
    user: {
      id: string;
      displayName: string;
      avatar: string | null;
    };
  },
) {
  io
    ?.to(`channel:${channelId}`)
    .to(serverRealtimeRoom(serverId, internal))
    .emit("action:item:comment:added", payload);
}

export function emitActionItemCommentDeleted(
  channelId: string,
  serverId: string,
  internal: boolean,
  payload: { commentId: string; actionItemId: string },
) {
  io
    ?.to(`channel:${channelId}`)
    .to(serverRealtimeRoom(serverId, internal))
    .emit("action:item:comment:deleted", payload);
}

/**
 * v0.73 #20 phase 2: dependency graph mutation.
 * Fan-out в channel + server rooms — Status Board (server-room) и
 * ActionItemDrawer (channel-room для source channel) обновляют свои
 * derived state'ы. Frontend гарантированно перезагружает оба item'а
 * (как блокирующего, так и заблокированного).
 */
export function emitActionItemDependencyChanged(
  channelId: string,
  serverId: string,
  internal: boolean,
  payload: {
    actionItemId: string;
    dependsOnActionItemId: string;
    kind: "added" | "removed";
  },
) {
  io
    ?.to(`channel:${channelId}`)
    .to(serverRealtimeRoom(serverId, internal))
    .emit("action:item:dependency:changed", payload);
}

/**
 * v0.73 #20 phase 3: escalation. Эмитится фоном cron'ом (см. escalation.ts)
 * на каждую задачу, которая overdue 48h+ и ещё не закрыта. Frontend
 * показывает desktop notification creator'у и assignee + badge в UI.
 */
export function emitActionItemEscalated(
  channelId: string,
  serverId: string,
  internal: boolean,
  payload: {
    actionItemId: string;
    title: string;
    serverId: string;
    channelId: string;
    dueAt: string | null;
    assigneeUserId: string | null;
    createdByUserId: string;
    escalatedAt: string;
  },
) {
  io
    ?.to(`channel:${channelId}`)
    .to(serverRealtimeRoom(serverId, internal))
    .emit("action:item:escalated", payload);
}

// ============================
// Incident Mode events
// ============================

/** Инцидент открыт — broadcast в server-room. Frontend добавляет в список. */
export function emitIncidentOpened(
  serverId: string,
  payload: {
    incidentId: string;
    serverId: string;
    title: string;
    channelId: string | null;
    openedByUserId: string;
    openedByName: string;
    openedAt: string;
  },
) {
  io?.to(`server:${serverId}`).emit("incident:opened", payload);
}

/** Инцидент закрыт — broadcast в server-room. Frontend обновляет статус + post-mortem. */
export function emitIncidentResolved(
  serverId: string,
  payload: {
    incidentId: string;
    serverId: string;
    resolvedAt: string;
    /** Сгенерён ли post-mortem (AI мог быть недоступен). */
    hasPostMortem: boolean;
  },
) {
  io?.to(`server:${serverId}`).emit("incident:resolved", payload);
}

// ============================
// Direct Messages (DM) events
// ============================

/** Новое DM-сообщение. Broadcast в room `dm:${conversationId}`. */
export function emitDmMessageNew(
  conversationId: string,
  payload: {
    messageId: string;
    conversationId: string;
    userId: string;
    displayName: string;
    avatar: string | null;
    /** True если автор — Bot shadow user. Default false. */
    isBot?: boolean;
    botRole?: BotRoleValue | null;
    content: string;
    createdAt: string;
    attachments?: AttachmentPayload[];
  },
) {
  io?.to(`dm:${conversationId}`).emit("dm:message:new", payload);
}

/** DM-сообщение отредактировано. */
export function emitDmMessageUpdated(
  conversationId: string,
  payload: {
    messageId: string;
    conversationId: string;
    content: string;
    editedAt: string;
  },
) {
  io?.to(`dm:${conversationId}`).emit("dm:message:updated", payload);
}

/** DM-сообщение удалено (soft). */
export function emitDmMessageDeleted(
  conversationId: string,
  payload: {
    messageId: string;
    conversationId: string;
    deletedAt: string;
  },
) {
  io?.to(`dm:${conversationId}`).emit("dm:message:deleted", payload);
}

/** Реакция на DM-сообщение добавлена. */
export function emitDmReactionAdded(
  conversationId: string,
  payload: {
    messageId: string;
    conversationId: string;
    emoji: string;
    userId: string;
  },
) {
  io?.to(`dm:${conversationId}`).emit("dm:reaction:added", payload);
}

/** Реакция на DM-сообщение снята. */
export function emitDmReactionRemoved(
  conversationId: string,
  payload: {
    messageId: string;
    conversationId: string;
    emoji: string;
    userId: string;
  },
) {
  io?.to(`dm:${conversationId}`).emit("dm:reaction:removed", payload);
}

/**
 * Обновление conversation в боковом списке у получателя — поднимает
 * convo в топ списка при новом message, обновляет previewText и lastMessageAt.
 *
 * Шлём индивидуально каждому участнику в его user-room `user:${userId}`.
 */
/**
 * v0.58: транскрипция audio-attachment'а обновилась — emit в room того
 * message'а. Если message в channel — channel:${channelId}; если в DM —
 * dm:${conversationId}. UI пересчитывает status badge и render transcript.
 */
export function emitAttachmentTranscriptUpdated(
  context: { channelId: string | null; conversationId: string | null },
  payload: {
    attachmentId: string;
    transcriptStatus: "NONE" | "PENDING" | "READY" | "FAILED";
    transcript: string | null;
    transcriptError: string | null;
  },
) {
  if (context.channelId) {
    io?.to(`channel:${context.channelId}`).emit("attachment:transcript:updated", payload);
  } else if (context.conversationId) {
    io?.to(`dm:${context.conversationId}`).emit("attachment:transcript:updated", payload);
  }
}

/**
 * v0.62 phase 2: Operational Tables realtime. Все mutations таблицы
 * (rename/desc/field add+update+delete/row add+update+delete) emit'ятся
 * в server room — клиенты у которых открыт OperationalTablePanel
 * получают свежий state без ручного reload.
 *
 * Используем server-wide room (не отдельный table-room): таблиц обычно
 * мало, listener-overhead минимальный, а server room уже подписан в
 * useServers / useChannels.
 */
export function emitTableEvent(
  serverId: string,
  kind:
    | "table:updated"
    | "table:deleted"
    | "table:field:added"
    | "table:field:updated"
    | "table:field:deleted"
    | "table:row:added"
    | "table:row:updated"
    | "table:row:deleted",
  payload: Record<string, unknown>,
) {
  io?.to(`server:${serverId}`).emit(kind, payload);
}

export function emitTrainingCatalogUpdated(serverId: string) {
  io?.to(`server:${serverId}`).emit("training:catalog:updated", { serverId });
}

/**
 * v0.61 shared listening room: emit при любом изменении MusicSession
 * (start / pause / resume / skip / stop / queue add). Payload null
 * означает stop / session disposed.
 */
export function emitMusicSessionUpdated(
  channelId: string,
  payload: object | null,
) {
  io?.to(`channel:${channelId}`).emit("music:session:updated", payload);
}

export function emitDmConversationBumped(
  userId: string,
  payload: {
    conversationId: string;
    lastMessageAt: string;
    /** Превью последнего сообщения (для unread + sidebar preview). */
    lastMessagePreview: string;
    /** Кто отправил последнее (если не я — это unread bump). */
    lastSenderUserId: string;
  },
) {
  io?.to(`user:${userId}`).emit("dm:conversation:bumped", payload);
}

// ============================
// Friendship events (v1.5.42 Discord-parity A1)
// ============================

/**
 * Минимальный shape user'а для friendship payload'ов. Frontend хватает для
 * рендера row'а (avatar + name) без отдельного fetch'а.
 */
type FriendActor = {
  id: string;
  displayName: string;
  avatar: string | null;
};

/**
 * Новый incoming PENDING request. Отправляется addressee — он должен увидеть
 * входящий запрос live (badge + toast).
 */
export function emitFriendRequestReceived(
  addresseeUserId: string,
  payload: {
    friendshipId: string;
    from: FriendActor;
    createdAt: string;
  },
) {
  io?.to(`user:${addresseeUserId}`).emit("friend:request:received", payload);
}

/**
 * Мой outgoing request был accepted. Отправляется requester'у — он видит, что
 * друг подтвердил.
 */
export function emitFriendRequestAccepted(
  requesterUserId: string,
  payload: {
    friendshipId: string;
    by: FriendActor;
    acceptedAt: string;
  },
) {
  io?.to(`user:${requesterUserId}`).emit("friend:request:accepted", payload);
}

/**
 * Friendship удалена (cancel PENDING / decline PENDING / unfriend ACCEPTED).
 * Шлём другой стороне — чтобы UI live-убрала row'у.
 */
export function emitFriendRemoved(
  otherUserId: string,
  payload: {
    friendshipId: string;
    /** Кто инициировал удаление. Frontend использует для UX message
     *  («X удалил вас из друзей» vs «вы удалили X»). */
    byUserId: string;
  },
) {
  io?.to(`user:${otherUserId}`).emit("friend:removed", payload);
}

/**
 * Меня заблокировали. Шлём blocked user'у — frontend гасит DM-write возможность,
 * убирает из «Друзья» live. Сам blocker свою UI обновляет через response API
 * call (не нужен self-emit).
 */
export function emitFriendBlocked(
  blockedUserId: string,
  payload: {
    friendshipId: string;
    byUserId: string;
  },
) {
  io?.to(`user:${blockedUserId}`).emit("friend:blocked", payload);
}
