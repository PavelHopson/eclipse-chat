import { useCallback, useEffect, useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import { ApiError, api, apiJson } from "../lib/api";
import { BOT_ROLE_LABELS, type BotRole } from "../lib/botRoles";
import { resolveAiMention } from "../lib/aiMention";
import {
  SocketEvents,
  type ActionItemPayload,
  type ActionItemPriority,
  type ActionItemStatus,
  type ActionItemType,
  type AttachmentPayload,
  type MessageDeletedPayload,
  type MessageNewPayload,
  type GitHubExternalEvent,
  type MessagePinnedPayload,
  type MessageUnpinnedPayload,
  type MessageUpdatedPayload,
  type ReactionAddedPayload,
  type ReactionRemovedPayload,
  type ThreadMetaUpdatePayload,
  type BotTypingPayload,
  type TypingStartPayload,
  type TypingStopPayload,
  type AttachmentTranscriptUpdatedPayload,
} from "../lib/socket";

export type TypingUser = {
  userId: string;
  displayName: string;
};

export type ReactionAggregate = {
  emoji: string;
  count: number;
  mine: boolean;
};

export type Attachment = AttachmentPayload;
export type { ActionItemStatus, ActionItemType };
export type MessageActionItem = ActionItemPayload;
export type CreateActionItemInput = {
  type: ActionItemType;
  title: string;
  description?: string | null;
  priority?: ActionItemPriority;
  assigneeUserId?: string | null;
  dueAt?: string | null;
};
export type MessageJumpResult =
  | { ok: true }
  | { ok: false; parentMessageId?: string; error: string };
export type ActionItemUpdatePatch = {
  status?: ActionItemStatus;
  title?: string;
  assigneeUserId?: string | null;
  dueAt?: string | null;
};

/** Payload, отправляемый клиентом на POST /messages. */
export type AttachmentUpload = {
  filename: string;
  mimeType: string;
  dataBase64: string;
  /** v0.66: pre-computed audio waveform peaks (Telegram-style viz).
   *  Считаются клиентом через Web Audio API. Optional — non-audio + случаи
   *  когда decode не удался. Backend дополнительно валидирует zod'ом. */
  waveformPeaks?: number[] | null;
};

export type MessageRow = {
  id: string;
  content: string;
  createdAt: string;
  /** ISO. Null = не редактировалось. */
  editedAt: string | null;
  /** ISO. Set = сообщение soft-deleted, content скрыт. */
  deletedAt: string | null;
  /** ISO. Set = сообщение закреплено. */
  pinnedAt: string | null;
  /** Verified external event provenance, normalized by the backend. */
  externalEvent?: GitHubExternalEvent | null;
  user: {
    id: string;
    displayName: string;
    avatar: string | null;
    isBot?: boolean;
    /** Taxonomy-роль бота. Null/undefined для human-сообщений и system @ai bot. */
    botRole?: BotRole | null;
  };
  /** Агрегированные реакции, отсортированы backend'ом по emoji. */
  reactions: ReactionAggregate[];
  /** Прикреплённые файлы, sorted by position asc. */
  attachments: Attachment[];
  /** Action layer поверх сообщения: task / decision / follow-up. */
  actionItems: MessageActionItem[];
  /** Количество reply'ев в thread (0 если нет). */
  threadReplyCount?: number;
  /** ISO последнего reply (для sort/age). Null если threadReplyCount=0. */
  threadLastReplyAt?: string | null;
  /** UI-only: оптимистично отправлено, ждём backend. */
  pending?: boolean;
  /** UI-only: backend вернул ошибку. */
  failed?: boolean;
};

type Sender = { id: string; displayName: string; avatar: string | null };

function defaultLifecycle<T extends {
  editedAt?: string | null;
  deletedAt?: string | null;
  pinnedAt?: string | null;
  reactions?: ReactionAggregate[];
  attachments?: Attachment[];
  actionItems?: MessageActionItem[];
}>(m: T): T & {
  editedAt: string | null;
  deletedAt: string | null;
  pinnedAt: string | null;
  reactions: ReactionAggregate[];
  attachments: Attachment[];
  actionItems: MessageActionItem[];
} {
  return {
    ...m,
    editedAt: m.editedAt ?? null,
    deletedAt: m.deletedAt ?? null,
    pinnedAt: m.pinnedAt ?? null,
    reactions: m.reactions ?? [],
    attachments: m.attachments ?? [],
    actionItems: m.actionItems ?? [],
  };
}

function sortMessageActionItems(items: MessageActionItem[]) {
  return items.slice().sort((a, b) => {
    if (a.status !== b.status) return a.status === "OPEN" ? -1 : 1;
    return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  });
}

function upsertMessageAction(messages: MessageRow[], action: MessageActionItem): MessageRow[] {
  return messages.map((message) => {
    if (message.id !== action.sourceMessageId) return message;
    const next = message.actionItems.filter((item) => item.id !== action.id);
    next.push(action);
    return {
      ...message,
      actionItems: sortMessageActionItems(next),
    };
  });
}

function mergeOpenActions(items: MessageActionItem[], action: MessageActionItem): MessageActionItem[] {
  if (action.status === "DONE") {
    return items.filter((item) => item.id !== action.id);
  }
  const next = items.filter((item) => item.id !== action.id);
  next.unshift(action);
  return next.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export function useMessages(
  channelId: string | null,
  socket: Socket | null,
  currentUserId?: string,
) {
  const [messages, setMessages] = useState<MessageRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(channelId));
  const [typingUsers, setTypingUsers] = useState<TypingUser[]>([]);
  const [openActionItems, setOpenActionItems] = useState<MessageActionItem[]>([]);
  /**
   * Bot «typing» indicator: локально после @mention ИЛИ socket bot:typing
   * от сервера (autoRespond / чужой @mention). Clear на bot message:new.
   */
  const [pendingBotTyping, setPendingBotTyping] = useState<{
    role: BotRole;
    label: string;
  } | null>(null);
  const pendingBotTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // v1.2.14 — Slash-команды. Ephemeral content от backend'а (например
  // /help) — баннер «только вы видите» в композере. Авто-clear через
  // 15 сек, dismiss-button — мгновенно.
  const [ephemeralBanner, setEphemeralBanner] = useState<string | null>(null);
  const ephemeralTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissEphemeralBanner = useCallback(() => {
    if (ephemeralTimerRef.current) {
      clearTimeout(ephemeralTimerRef.current);
      ephemeralTimerRef.current = null;
    }
    setEphemeralBanner(null);
  }, []);

  // Reset on a room change, but keep the visible history during a socket reconnect.
  const [historyChannelId, setHistoryChannelId] = useState(channelId);
  if (historyChannelId !== channelId) {
    setHistoryChannelId(channelId);
    setMessages([]);
    setOpenActionItems([]);
    setTypingUsers([]);
    setPendingBotTyping(null);
    setEphemeralBanner(null);
    setError(null);
    setLoading(Boolean(channelId));
  }

  const channelIdRef = useRef<string | null>(channelId);
  channelIdRef.current = channelId;
  const currentUserIdRef = useRef<string | undefined>(currentUserId);
  currentUserIdRef.current = currentUserId;
  const historyRequestRef = useRef<AbortController | null>(null);

  /**
   * Per-user typing expiry timers. Auto-remove если typing:stop не пришёл
   * за 5 секунд (защита от broken sockets / orphan typing state).
   */
  const typingTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // Очищаем все таймеры на unmount + при смене канала
  useEffect(() => {
    for (const t of typingTimers.current.values()) clearTimeout(t);
    typingTimers.current.clear();
  }, [channelId]);
  useEffect(() => {
    return () => {
      for (const t of typingTimers.current.values()) clearTimeout(t);
      typingTimers.current.clear();
    };
  }, []);
  const clearPendingBotTyping = useCallback(() => {
    setPendingBotTyping(null);
    if (pendingBotTimerRef.current) {
      clearTimeout(pendingBotTimerRef.current);
      pendingBotTimerRef.current = null;
    }
  }, []);

  // Clear bot typing при смене канала / unmount
  useEffect(() => {
    clearPendingBotTyping();
  }, [channelId, clearPendingBotTyping]);

  useEffect(() => {
    if (!channelId) return;
    // A jump to a message supersedes history, but not the room's list of open actions.
    const history = new AbortController();
    const actions = new AbortController();
    historyRequestRef.current = history;
    const { signal } = history;
    setLoading(true);
    apiJson<{ messages: MessageRow[] }>(
      `/api/channels/${encodeURIComponent(channelId)}/messages?take=80`,
      { signal },
    )
      .then((data) => {
        if (!signal.aborted) {
          setMessages(data.messages.map((m) => defaultLifecycle(m)));
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (!signal.aborted) {
          setError(e instanceof ApiError ? e.message : "Не удалось загрузить сообщения");
        }
      })
      .finally(() => {
        if (!signal.aborted) {
          setLoading(false);
        }
      });

    apiJson<{ actions: MessageActionItem[] }>(
      `/api/channels/${encodeURIComponent(channelId)}/actions?status=OPEN`,
      { signal: actions.signal },
    )
      .then((data) => {
        if (!actions.signal.aborted) {
          setOpenActionItems(data.actions);
        }
      })
      .catch(() => {
        if (!actions.signal.aborted) {
          setOpenActionItems([]);
        }
      });

    if (socket) {
      socket.emit(SocketEvents.ChannelJoin, channelId);
    }
    return () => {
      historyRequestRef.current?.abort();
      historyRequestRef.current = null;
      actions.abort();
      if (socket && channelId) {
        socket.emit(SocketEvents.ChannelLeave, channelId);
      }
    };
  }, [channelId, socket]);

  const loadAroundMessage = useCallback(async (messageId: string): Promise<MessageJumpResult> => {
    const activeChannelId = channelIdRef.current;
    if (!activeChannelId) {
      return { ok: false, error: "Сначала выберите комнату" };
    }
    setLoading(true);
    setError(null);
    historyRequestRef.current?.abort();
    const history = new AbortController();
    historyRequestRef.current = history;
    const isCurrent = () => !history.signal.aborted && channelIdRef.current === activeChannelId;
    try {
      const params = new URLSearchParams({ take: "80", around: messageId });
      const res = await api(
        `/api/channels/${encodeURIComponent(activeChannelId)}/messages?${params.toString()}`,
        { signal: history.signal },
      );
      if (!res.ok) {
        let body: { error?: string; parentMessageId?: string } = {};
        try {
          body = (await res.json()) as typeof body;
        } catch {
          // Non-JSON proxy error. Keep the safe generic message below.
        }
        if (!isCurrent()) return { ok: false, error: "Комната уже изменилась" };
        if (res.status === 409 && body.parentMessageId) {
          return {
            ok: false,
            parentMessageId: body.parentMessageId,
            error: "Источник находится внутри обсуждения",
          };
        }
        const message = body.error ?? `HTTP ${res.status}`;
        setError(message);
        return { ok: false, error: message };
      }
      const data = (await res.json()) as { messages: MessageRow[] };
      if (!isCurrent()) return { ok: false, error: "Комната уже изменилась" };
      setMessages(data.messages.map((message) => defaultLifecycle(message)));
      return { ok: true };
    } catch (e) {
      if (!isCurrent()) return { ok: false, error: "Комната уже изменилась" };
      const message = e instanceof Error ? e.message : "Не удалось открыть источник";
      setError(message);
      return { ok: false, error: message };
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, []);

  // socket: message:new
  useEffect(() => {
    if (!socket) return;
    const handler = (p: MessageNewPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      if (p.isBot) {
        clearPendingBotTyping();
      }
      setMessages((prev) => {
        if (prev.some((m) => m.id === p.messageId)) return prev;
        const optimisticIdx = prev.findIndex(
          (m) => m.pending && m.user.id === p.userId && m.content === p.content,
        );
        const incoming: MessageRow = {
          id: p.messageId,
          content: p.content,
          createdAt: p.createdAt,
          editedAt: null,
          deletedAt: null,
          pinnedAt: null,
          externalEvent: p.externalEvent ?? null,
          user: {
            id: p.userId,
            displayName: p.displayName,
            avatar: p.avatar,
            isBot: p.isBot ?? false,
            botRole: p.botRole ?? null,
          },
          reactions: [],
          attachments: p.attachments ?? [],
          actionItems: [],
        };
        if (optimisticIdx >= 0) {
          const next = prev.slice();
          next[optimisticIdx] = incoming;
          return next;
        }
        return [...prev, incoming];
      });
    };
    socket.on(SocketEvents.MessageNew, handler);
    return () => {
      socket.off(SocketEvents.MessageNew, handler);
    };
  }, [socket]);

  useEffect(() => {
    if (!socket) return;
    const onCreated = (payload: ActionItemPayload) => {
      if (payload.channelId !== channelIdRef.current) return;
      setMessages((prev) => upsertMessageAction(prev, payload));
      setOpenActionItems((prev) => mergeOpenActions(prev, payload));
    };
    const onUpdated = (payload: ActionItemPayload) => {
      if (payload.channelId !== channelIdRef.current) return;
      setMessages((prev) => upsertMessageAction(prev, payload));
      setOpenActionItems((prev) => mergeOpenActions(prev, payload));
    };
    socket.on(SocketEvents.ActionItemCreated, onCreated);
    socket.on(SocketEvents.ActionItemUpdated, onUpdated);
    return () => {
      socket.off(SocketEvents.ActionItemCreated, onCreated);
      socket.off(SocketEvents.ActionItemUpdated, onUpdated);
    };
  }, [socket]);

  // socket: typing:start / typing:stop
  useEffect(() => {
    if (!socket) return;
    const onStart = (p: TypingStartPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      if (p.userId === currentUserIdRef.current) return; // не показываем себя
      setTypingUsers((prev) => {
        if (prev.some((u) => u.userId === p.userId)) {
          // Обновить displayName на случай если поменялось
          return prev.map((u) => (u.userId === p.userId ? { ...u, displayName: p.displayName } : u));
        }
        return [...prev, { userId: p.userId, displayName: p.displayName }];
      });
      // Reset auto-expire таймер
      const existing = typingTimers.current.get(p.userId);
      if (existing) clearTimeout(existing);
      const t = setTimeout(() => {
        typingTimers.current.delete(p.userId);
        setTypingUsers((prev) => prev.filter((u) => u.userId !== p.userId));
      }, 5_000);
      typingTimers.current.set(p.userId, t);
    };
    const onStop = (p: TypingStopPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      setTypingUsers((prev) => prev.filter((u) => u.userId !== p.userId));
      const t = typingTimers.current.get(p.userId);
      if (t) {
        clearTimeout(t);
        typingTimers.current.delete(p.userId);
      }
    };
    socket.on(SocketEvents.TypingStart, onStart);
    socket.on(SocketEvents.TypingStop, onStop);
    return () => {
      socket.off(SocketEvents.TypingStart, onStart);
      socket.off(SocketEvents.TypingStop, onStop);
    };
  }, [socket]);

  // socket: bot:typing (server-side AI generation)
  useEffect(() => {
    if (!socket) return;
    const onBotTyping = (p: BotTypingPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      if (p.userId === currentUserIdRef.current) return;
      setPendingBotTyping({ role: p.botRole, label: p.displayName });
      if (pendingBotTimerRef.current) clearTimeout(pendingBotTimerRef.current);
      pendingBotTimerRef.current = setTimeout(() => {
        setPendingBotTyping(null);
        pendingBotTimerRef.current = null;
      }, 30_000);
    };
    socket.on(SocketEvents.BotTyping, onBotTyping);
    return () => {
      socket.off(SocketEvents.BotTyping, onBotTyping);
    };
  }, [socket]);

  /** Emit typing:start (для composer'а). Backend сам resolve'ит displayName. */
  const emitTypingStart = useCallback(() => {
    if (!socket || !channelId) return;
    socket.emit(SocketEvents.TypingStart, channelId);
  }, [socket, channelId]);

  const emitTypingStop = useCallback(() => {
    if (!socket || !channelId) return;
    socket.emit(SocketEvents.TypingStop, channelId);
  }, [socket, channelId]);

  // socket: reaction:added / reaction:removed
  useEffect(() => {
    if (!socket) return;
    const onAdded = (p: ReactionAddedPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      const isMine = p.userId === currentUserIdRef.current;
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== p.messageId) return m;
          const idx = m.reactions.findIndex((r) => r.emoji === p.emoji);
          if (idx >= 0) {
            const next = m.reactions.slice();
            const cur = next[idx];
            next[idx] = { emoji: cur.emoji, count: cur.count + 1, mine: cur.mine || isMine };
            return { ...m, reactions: next };
          }
          return { ...m, reactions: [...m.reactions, { emoji: p.emoji, count: 1, mine: isMine }] };
        }),
      );
    };
    const onRemoved = (p: ReactionRemovedPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      const isMine = p.userId === currentUserIdRef.current;
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== p.messageId) return m;
          const idx = m.reactions.findIndex((r) => r.emoji === p.emoji);
          if (idx < 0) return m;
          const cur = m.reactions[idx];
          const nextCount = Math.max(0, cur.count - 1);
          if (nextCount === 0) {
            return { ...m, reactions: m.reactions.filter((r) => r.emoji !== p.emoji) };
          }
          const next = m.reactions.slice();
          next[idx] = { emoji: cur.emoji, count: nextCount, mine: isMine ? false : cur.mine };
          return { ...m, reactions: next };
        }),
      );
    };
    socket.on(SocketEvents.ReactionAdded, onAdded);
    socket.on(SocketEvents.ReactionRemoved, onRemoved);
    return () => {
      socket.off(SocketEvents.ReactionAdded, onAdded);
      socket.off(SocketEvents.ReactionRemoved, onRemoved);
    };
  }, [socket]);

  // socket: message:updated / deleted / pinned / unpinned
  useEffect(() => {
    if (!socket) return;
    const onUpdated = (p: MessageUpdatedPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === p.messageId ? { ...m, content: p.content, editedAt: p.editedAt } : m,
        ),
      );
    };
    const onDeleted = (p: MessageDeletedPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      // v1.2.9 — удалённые сообщения убираем из истории чата полностью
      // (не оставляем tombstone «сообщение удалено»). В БД soft-delete
      // остаётся для audit/recovery, но в UI их нет.
      setMessages((prev) => prev.filter((m) => m.id !== p.messageId));
      setOpenActionItems((prev) => prev.filter((item) => item.sourceMessageId !== p.messageId));
    };
    const onPinned = (p: MessagePinnedPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      setMessages((prev) =>
        prev.map((m) => (m.id === p.messageId ? { ...m, pinnedAt: p.pinnedAt } : m)),
      );
    };
    const onUnpinned = (p: MessageUnpinnedPayload) => {
      if (p.channelId !== channelIdRef.current) return;
      setMessages((prev) =>
        prev.map((m) => (m.id === p.messageId ? { ...m, pinnedAt: null } : m)),
      );
    };
    socket.on(SocketEvents.MessageUpdated, onUpdated);
    socket.on(SocketEvents.MessageDeleted, onDeleted);
    socket.on(SocketEvents.MessagePinned, onPinned);
    socket.on(SocketEvents.MessageUnpinned, onUnpinned);
    return () => {
      socket.off(SocketEvents.MessageUpdated, onUpdated);
      socket.off(SocketEvents.MessageDeleted, onDeleted);
      socket.off(SocketEvents.MessagePinned, onPinned);
      socket.off(SocketEvents.MessageUnpinned, onUnpinned);
    };
  }, [socket]);

  // socket: thread:meta:update — обновляем threadReplyCount + threadLastReplyAt
  // на root-сообщении в main feed. Realtime бейдж «N replies».
  useEffect(() => {
    if (!socket) return;
    const onThreadMeta = (p: ThreadMetaUpdatePayload) => {
      if (p.channelId !== channelIdRef.current) return;
      setMessages((prev) =>
        prev.map((m) =>
          m.id === p.rootId
            ? { ...m, threadReplyCount: p.replyCount, threadLastReplyAt: p.lastReplyAt }
            : m,
        ),
      );
    };
    socket.on(SocketEvents.ThreadMetaUpdate, onThreadMeta);
    return () => {
      socket.off(SocketEvents.ThreadMetaUpdate, onThreadMeta);
    };
  }, [socket]);

  // v0.58 voice transcription: подписываемся на attachment:transcript:updated,
  // ищем attachment в messages-array и обновляем его поля. attachmentId
  // уникален в БД, так что matching по id безопасен.
  useEffect(() => {
    if (!socket) return;
    const onTranscript = (p: AttachmentTranscriptUpdatedPayload) => {
      setMessages((prev) =>
        prev.map((m) => {
          if (!m.attachments?.some((a) => a.id === p.attachmentId)) return m;
          return {
            ...m,
            attachments: m.attachments.map((a) =>
              a.id === p.attachmentId
                ? {
                    ...a,
                    transcript: p.transcript,
                    transcriptStatus: p.transcriptStatus,
                    transcriptError: p.transcriptError,
                  }
                : a,
            ),
          };
        }),
      );
    };
    socket.on(SocketEvents.AttachmentTranscriptUpdated, onTranscript);
    return () => {
      socket.off(SocketEvents.AttachmentTranscriptUpdated, onTranscript);
    };
  }, [socket]);

  const sendMessage = useCallback(
    async (
      content: string,
      sender: Sender,
      attachments: AttachmentUpload[] = [],
      /** Operator slash-command: создать ActionItem из этого сообщения. */
      actionItem?: { type: ActionItemType },
    ): Promise<boolean> => {
      if (!channelId) return false;
      const trimmed = content.trim();
      if (!trimmed && attachments.length === 0) return false;
      setError(null);

      const localId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      // Optimistic attachments: для preview используем dataBase64 как inline
      // image src через `data:` URI, чтобы пока сервер не ответил, в UI
      // уже было видно что прикреплено. После socket message:new — заменим.
      const optimisticAttachments: Attachment[] = attachments.map((a, i) => ({
        id: `local-att-${i}`,
        filename: a.filename,
        mimeType: a.mimeType,
        size: Math.ceil((a.dataBase64.length * 3) / 4),
        url: `data:${a.mimeType};base64,${a.dataBase64}`,
        thumbnailUrl: null,
        width: null,
        height: null,
        position: i,
      }));
      const optimistic: MessageRow = {
        id: localId,
        content: trimmed,
        createdAt: new Date().toISOString(),
        editedAt: null,
        deletedAt: null,
        pinnedAt: null,
        user: sender,
        reactions: [],
        attachments: optimisticAttachments,
        actionItems: [],
        pending: true,
      };
      setMessages((prev) => [...prev, optimistic]);

      // Detect AI mention в исходящем тексте — показать typing indicator
      // (clear'нется на bot reply socket'ом или 30s safety timeout).
      const aiMatch = resolveAiMention(trimmed);

      try {
        const resp = await apiJson<unknown>(
          `/api/channels/${encodeURIComponent(channelId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify({
              content: trimmed,
              attachments: attachments.length > 0 ? attachments : undefined,
              actionItem: actionItem ?? undefined,
            }),
          },
        );
        // v1.2.14 — Slash-команды. Backend для ephemeral (типа /help)
        // возвращает { ephemeral: { content } } вместо message JSON.
        // В этом случае:
        //   - optimistic-row убираем (нет socket message:new — он не
        //     появится никогда);
        //   - показываем баннер с content в композере (auto-clear 15s).
        if (
          resp &&
          typeof resp === "object" &&
          "ephemeral" in resp &&
          typeof (resp as { ephemeral?: { content?: string } }).ephemeral
            ?.content === "string"
        ) {
          const content = (resp as { ephemeral: { content: string } })
            .ephemeral.content;
          setMessages((prev) => prev.filter((m) => m.id !== localId));
          if (ephemeralTimerRef.current) {
            clearTimeout(ephemeralTimerRef.current);
          }
          setEphemeralBanner(content);
          ephemeralTimerRef.current = setTimeout(() => {
            setEphemeralBanner(null);
            ephemeralTimerRef.current = null;
          }, 15_000);
          return true;
        }
        if (aiMatch) {
          setPendingBotTyping({
            role: aiMatch.role,
            label: BOT_ROLE_LABELS[aiMatch.role],
          });
          if (pendingBotTimerRef.current) clearTimeout(pendingBotTimerRef.current);
          pendingBotTimerRef.current = setTimeout(() => {
            setPendingBotTyping(null);
            pendingBotTimerRef.current = null;
          }, 30_000);
        }
        setTimeout(() => {
          setMessages((prev) =>
            prev.map((m) => (m.id === localId && m.pending ? { ...m, pending: false } : m)),
          );
        }, 10_000);
        return true;
      } catch (e) {
        setMessages((prev) =>
          prev.map((m) => (m.id === localId ? { ...m, pending: false, failed: true } : m)),
        );
        setError(e instanceof ApiError ? e.message : "Не удалось отправить");
        return false;
      }
    },
    [channelId],
  );

  const retryMessage = useCallback(
    async (messageId: string, sender: Sender): Promise<boolean> => {
      const target = messages.find((m) => m.id === messageId);
      if (!target || !channelId) return false;
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      return sendMessage(target.content, sender);
    },
    [messages, channelId, sendMessage],
  );

  const editMessage = useCallback(async (messageId: string, content: string): Promise<boolean> => {
    const trimmed = content.trim();
    if (!trimmed) return false;
    setError(null);
    try {
      await apiJson(`/api/messages/${encodeURIComponent(messageId)}`, {
        method: "PATCH",
        body: JSON.stringify({ content: trimmed }),
      });
      // Socket message:updated придёт и обновит state — никакой local mutation.
      return true;
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Не удалось изменить");
      return false;
    }
  }, []);

  const deleteMessage = useCallback(async (messageId: string): Promise<boolean> => {
    setError(null);
    try {
      const res = await api(`/api/messages/${encodeURIComponent(messageId)}`, { method: "DELETE" });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) msg = body.error;
        } catch {
          /* non-json */
        }
        setError(msg);
        return false;
      }
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось удалить");
      return false;
    }
  }, []);

  const pinMessage = useCallback(async (messageId: string): Promise<boolean> => {
    setError(null);
    try {
      await apiJson(`/api/messages/${encodeURIComponent(messageId)}/pin`, { method: "POST" });
      return true;
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Не удалось закрепить");
      return false;
    }
  }, []);

  const unpinMessage = useCallback(async (messageId: string): Promise<boolean> => {
    setError(null);
    try {
      const res = await api(`/api/messages/${encodeURIComponent(messageId)}/pin`, { method: "DELETE" });
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) msg = body.error;
        } catch {
          /* non-json */
        }
        setError(msg);
        return false;
      }
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось открепить");
      return false;
    }
  }, []);

  const addReaction = useCallback(async (messageId: string, emoji: string): Promise<boolean> => {
    setError(null);
    try {
      await apiJson(`/api/messages/${encodeURIComponent(messageId)}/reactions`, {
        method: "POST",
        body: JSON.stringify({ emoji }),
      });
      return true;
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Не удалось добавить реакцию");
      return false;
    }
  }, []);

  const removeReaction = useCallback(async (messageId: string, emoji: string): Promise<boolean> => {
    setError(null);
    try {
      const res = await api(
        `/api/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(emoji)}`,
        { method: "DELETE" },
      );
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try {
          const body = (await res.json()) as { error?: string };
          if (body?.error) msg = body.error;
        } catch {
          /* non-json */
        }
        setError(msg);
        return false;
      }
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Не удалось снять реакцию");
      return false;
    }
  }, []);

  /** Toggle: если mine=true → remove, иначе add. */
  const toggleReaction = useCallback(
    async (messageId: string, emoji: string): Promise<boolean> => {
      const m = messages.find((x) => x.id === messageId);
      const existing = m?.reactions.find((r) => r.emoji === emoji);
      if (existing?.mine) {
        return removeReaction(messageId, emoji);
      }
      return addReaction(messageId, emoji);
    },
    [messages, addReaction, removeReaction],
  );

  const createActionItem = useCallback(
    async (
      messageId: string,
      input: CreateActionItemInput,
    ): Promise<MessageActionItem | null> => {
      setError(null);
      try {
        const data = await apiJson<{ action: MessageActionItem }>(
          `/api/messages/${encodeURIComponent(messageId)}/actions`,
          {
            method: "POST",
            body: JSON.stringify(input),
          },
        );
        setMessages((prev) => upsertMessageAction(prev, data.action));
        setOpenActionItems((prev) => mergeOpenActions(prev, data.action));
        return data.action;
      } catch (e) {
        setError(e instanceof ApiError ? e.message : "Не удалось создать action item");
        return null;
      }
    },
    [],
  );

  const updateActionItem = useCallback(
    async (actionId: string, patch: ActionItemUpdatePatch): Promise<boolean> => {
      setError(null);
      try {
        const data = await apiJson<{ action: MessageActionItem }>(
          `/api/actions/${encodeURIComponent(actionId)}`,
          {
            method: "PATCH",
            body: JSON.stringify(patch),
          },
        );
        setMessages((prev) => upsertMessageAction(prev, data.action));
        setOpenActionItems((prev) => mergeOpenActions(prev, data.action));
        return true;
      } catch (e) {
        setError(e instanceof ApiError ? e.message : "Не удалось обновить action item");
        return false;
      }
    },
    [],
  );

  const updateActionItemStatus = useCallback(
    async (actionId: string, status: ActionItemStatus): Promise<boolean> => {
      return updateActionItem(actionId, { status });
    },
    [updateActionItem],
  );

  return {
    messages,
    openActionItems,
    error,
    loading,
    pendingBotTyping,
    ephemeralBanner,
    dismissEphemeralBanner,
    sendMessage,
    retryMessage,
    editMessage,
    deleteMessage,
    pinMessage,
    unpinMessage,
    addReaction,
    removeReaction,
    toggleReaction,
    createActionItem,
    updateActionItem,
    updateActionItemStatus,
    loadAroundMessage,
    typingUsers,
    emitTypingStart,
    emitTypingStop,
  };
}
