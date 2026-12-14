import { attachmentSource, needsAttachmentSession, useAttachmentAccess } from "../hooks/useAttachmentAccess";
import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar } from "./Avatar";
import { ConversationState } from "./ConversationState";
import { EclipseUiIcon } from "./icons/EclipseUiIcon";
import { localDateInput } from "../lib/conversationNavigation";
import { ACTION_KIND } from "../lib/actionDraft";
import { EmptyState } from "./EmptyState";
import { EmptySearchIcon } from "./EmptyIcons";
import type {
  SearchActionHit,
  SearchFileHit,
  SearchMessageHit,
  SearchResults,
} from "../hooks/useSearch";
import {
  useSemanticSearch,
  type SemanticHit,
  type SemanticMemoryHit,
} from "../hooks/useSemanticSearch";
import type { ActionItemType } from "../lib/socket";

/**
 * SearchOverlay — operational search с tabs (v0.57).
 *
 * Categories: Сообщения / Дела / Файлы. Counter в tab показывает количество
 * hits. Auto-switch на первую non-empty категорию при изменении query —
 * чтобы user не залип на пустой tab.
 */

type Props = {
  query: string;
  setQuery: (q: string) => void;
  results: SearchResults;
  loading: boolean;
  error: string | null;
  onSelectMessage: (hit: SearchMessageHit) => void;
  onRetry?: () => void;
  onSelectAction: (hit: SearchActionHit) => void;
  onSelectFile: (hit: SearchFileHit) => void;
  onSelectMemory: (hit: SemanticMemoryHit) => void;
  onClose: () => void;
  /** v0.77 #21: serverId для semantic-search tab. Null = hide tab. */
  semanticServerId?: string | null;
  /** v1.5.23 — filter row controls. Optional — если parent не передал,
   *  filters не показываются (backward compat). */
  filters?: {
    since: string | null;
    until: string | null;
    channelId: string | null;
  };
  onChangeFilters?: (next: {
    since: string | null;
    until: string | null;
    channelId: string | null;
  }) => void;
  /** Список channels для select'а. */
  channels?: Array<{ id: string; name: string }>;
  quickItems?: QuickNavItem[];
};

type Tab = "messages" | "actions" | "files" | "semantic";
type QuickKind = QuickNavItem["kind"];

export type QuickNavItem = {
  id: string;
  label: string;
  detail: string;
  glyph: string;
  kind: "channel" | "dm" | "table" | "view" | "settings";
  onSelect: () => void;
};

const QUICK_KIND_META: Record<
  QuickKind,
  { group: string; glyph: string; label: string }
> = {
  view: { group: "Навигация", glyph: "→", label: "Экран" },
  channel: { group: "Каналы", glyph: "#", label: "Канал" },
  dm: { group: "Личные", glyph: "@", label: "Диалог" },
  table: { group: "Данные", glyph: "▦", label: "Таблица" },
  settings: { group: "Настройки", glyph: "⚙", label: "Раздел" },
};
const QUICK_KIND_ORDER: QuickKind[] = [
  "view",
  "dm",
  "channel",
  "table",
  "settings",
];
const QUICK_RECENTS_KEY = "ec.commandPalette.recent";
const QUICK_RECENTS_LIMIT = 6;

function readQuickRecentIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(QUICK_RECENTS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((id): id is string => typeof id === "string");
  } catch {
    return [];
  }
}

// v1.1.95 slice 6: inline-style консоли SearchOverlay вынесены в
// классы .ec-search-* (components.css). JS-hover hit-row убран.

const ACTION_TYPE_META: Record<
  ActionItemType,
  { glyph: string; color: string; label: string }
> = {
  TASK: { glyph: "▣", color: "var(--ec-status-exec)", label: "Задача" },
  DECISION: { glyph: "◆", color: "var(--ec-accent)", label: "Решение" },
  FOLLOW_UP: { glyph: "○", color: "var(--ec-status-warn)", label: "Follow-up" },
  RISK: { glyph: "!", color: "var(--ec-status-risk)", label: "Риск" },
  REQUIREMENT: { glyph: "≡", color: "var(--ec-accent-2)", label: "Требование" },
};

function highlight(content: string, query: string): React.ReactNode[] {
  const q = query.trim();
  if (!q) return [content];
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(${escaped})`, "gi");
  const parts = content.split(re);
  return parts.map((part, i) => {
    if (i % 2 === 1) {
      return (
        <mark
          key={i}
          style={{
            background: "var(--ec-accent-soft)",
            color: "var(--ec-accent)",
            padding: "0 2px",
            borderRadius: 2,
          }}
        >
          {part}
        </mark>
      );
    }
    return <span key={i}>{part}</span>;
  });
}

function formatHitDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleString("ru-RU", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function SearchOverlay({
  onRetry,
  query,
  setQuery,
  results,
  loading,
  error,
  onSelectMessage,
  onSelectAction,
  onSelectFile,
  onSelectMemory,
  onClose,
  semanticServerId,
  filters,
  onChangeFilters,
  channels,
  quickItems = [],
}: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const [preview, setPreview] = useState<
    { kind: "message"; hit: SearchMessageHit } | { kind: "action"; hit: SearchActionHit } | { kind: "file"; hit: SearchFileHit } | null
  >(null);
  const previewRef = useRef(preview);
  previewRef.current = preview;
  const previewTitleRef = useRef<HTMLHeadingElement>(null);
  const resultTriggerRef = useRef<HTMLElement | null>(null);
  const choosePreview = (next: NonNullable<typeof preview>) => {
    resultTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setPreview(next);
  };
  const closePreview = () => {
    setPreview(null);
    requestAnimationFrame(() => resultTriggerRef.current?.focus({ preventScroll: true }));
  };
  useEffect(() => { if (preview) previewTitleRef.current?.focus(); }, [preview]);
  useEffect(() => { setPreview(null); }, [query, filters?.since, filters?.until, filters?.channelId]);
  const quickButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [tab, setTab] = useState<Tab>("messages");
  useEffect(() => { setPreview(null); }, [tab]);
  const [activeQuickIndex, setActiveQuickIndex] = useState(0);
  const [recentQuickIds, setRecentQuickIds] = useState<string[]>(readQuickRecentIds);
  const semantic = useSemanticSearch(
    semanticServerId ?? null,
    query,
    tab === "semantic",
  );

  // Auto-switch на первую non-empty категорию когда results меняются —
  // если текущий tab пуст, а другой имеет hits, prefer non-empty.
  // Semantic в auto-switch не участвует: это explicit choice пользователя.
  const counts = useMemo(
    () => ({
      messages: results.messages.length,
      actions: results.actions.length,
      files: results.files.length,
      semantic: semantic.hits.length + semantic.memoryHits.length,
    }),
    [results, semantic.hits.length, semantic.memoryHits.length],
  );

  const autoQuery = useRef("");
  useEffect(() => {
    if (loading) { autoQuery.current = query; return; }
    if (query !== autoQuery.current || query.trim().length < 2) return;
    autoQuery.current = "";
    if (tab === "semantic") return;
    if (counts[tab] > 0) return;
    if (counts.messages > 0) setTab("messages");
    else if (counts.actions > 0) setTab("actions");
    else if (counts.files > 0) setTab("files");
  }, [counts, query, loading]);

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (previewRef.current) { setPreview(null); requestAnimationFrame(() => resultTriggerRef.current?.focus({ preventScroll: true })); }
        else closeRef.current();
      }
      if (e.key !== "Tab") return;
      const nodes = Array.from(panelRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), summary, a[href], [tabindex="0"]') ?? [])
        .filter(node => node.getClientRects().length > 0);
      const first = nodes[0], last = nodes[nodes.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first?.focus(); }
    };
    document.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, []);

  const truncated = query.trim().length >= 2;
  const totalHits = counts.messages + counts.actions + counts.files;
  // Semantic-tab показываем только если есть serverId + не «notConfigured».
  // Если backend вернул 503 — скрываем chip, чтобы не дразнить юзера.
  const semanticAvailable =
    Boolean(semanticServerId) && !semantic.notConfigured;
  const quickMatches = useMemo(() => {
    const q = query.trim().toLocaleLowerCase("ru-RU");
    if (q) {
      return quickItems.filter((item) =>
          `${item.label} ${item.detail}`.toLocaleLowerCase("ru-RU").includes(q),
        ).slice(0, 10);
    }
    const recentItems = recentQuickIds
      .map((id) => quickItems.find((item) => item.id === id))
      .filter((item): item is QuickNavItem => Boolean(item))
      .slice(0, 4);
    const recentSet = new Set(recentItems.map((item) => item.id));
    const regularItems = quickItems
      .filter((item) => !recentSet.has(item.id))
      .slice(0, Math.max(6, 10 - recentItems.length));
    return [...recentItems, ...regularItems];
  }, [query, quickItems, recentQuickIds]);
  const quickGroups = useMemo(() => {
    const q = query.trim();
    const recentCount = q
      ? 0
      : recentQuickIds
          .map((id) => quickItems.find((item) => item.id === id))
          .filter((item): item is QuickNavItem => Boolean(item))
          .slice(0, 4).length;
    const groups: Array<{
      key: string;
      title: string;
      items: Array<{ item: QuickNavItem; index: number }>;
    }> = [];
    if (recentCount > 0) {
      groups.push({
        key: "recent",
        title: "Недавние",
        items: quickMatches
          .map((item, index) => ({ item, index }))
          .filter(({ index }) => index < recentCount),
      });
    }
    groups.push(...QUICK_KIND_ORDER.map((kind) => ({
      kind,
      key: kind,
      title: QUICK_KIND_META[kind].group,
      items: quickMatches
        .map((item, index) => ({ item, index }))
        .filter(({ item, index }) => item.kind === kind && index >= recentCount),
    })));
    return groups.filter((group) => group.items.length > 0);
  }, [query, quickItems, quickMatches, recentQuickIds]);

  useEffect(() => {
    setActiveQuickIndex(0);
  }, [query, quickMatches.length]);

  useEffect(() => {
    if (quickMatches.length === 0) return;
    const lastIndex = quickMatches.length - 1;
    setActiveQuickIndex((current) => Math.min(current, lastIndex));
  }, [quickMatches.length]);

  useEffect(() => {
    quickButtonRefs.current[activeQuickIndex]?.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }, [activeQuickIndex]);

  const activateQuickItem = (item: QuickNavItem) => {
    setRecentQuickIds((current) => {
      const next = [item.id, ...current.filter((id) => id !== item.id)].slice(
        0,
        QUICK_RECENTS_LIMIT,
      );
      try {
        window.localStorage.setItem(QUICK_RECENTS_KEY, JSON.stringify(next));
      } catch {
        // localStorage can be unavailable in hardened browser modes; navigation still works.
      }
      return next;
    });
    item.onSelect();
    onClose();
  };
  const clearRecentQuickItems = () => {
    setRecentQuickIds([]);
    try {
      window.localStorage.removeItem(QUICK_RECENTS_KEY);
    } catch {
      // localStorage can be unavailable in hardened browser modes; UI state is still cleared.
    }
  };

  return (
    <div
      className="ec-search-overlay ec-search-refined"
      onClick={(e) => e.target === e.currentTarget && onClose()}
      role="dialog"
      aria-modal="true"
      aria-label="Операционный поиск"
    >
      <div ref={panelRef} className={"ec-search-panel" + (preview ? " has-preview" : "")}>
        <div className="ec-server-header-edge ec-search-bar">
          <EclipseUiIcon name="search" size={20} />
          <input
            ref={inputRef}
            type="search"
            aria-label="Поиск в пространстве"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (truncated && e.key === "ArrowDown") {
                const first = panelRef.current?.querySelector<HTMLButtonElement>(".ec-search-hit");
                if (first) { e.preventDefault(); first.focus(); return; }
              }
              if (quickMatches.length === 0) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveQuickIndex((current) => (current + 1) % quickMatches.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveQuickIndex((current) =>
                  (current - 1 + quickMatches.length) % quickMatches.length,
                );
                return;
              }
              if (e.key === "Enter") {
                const item = quickMatches[activeQuickIndex];
                if (!item) return;
                e.preventDefault();
                activateQuickItem(item);
              }
            }}
            placeholder="Поиск по сообщениям, каналам, файлам…"
            className="ec-search-input"
            aria-controls={quickMatches.length > 0 ? "ec-command-palette-list" : undefined}
            aria-activedescendant={
              quickMatches[activeQuickIndex]
                ? `ec-command-palette-${quickMatches[activeQuickIndex].id}`
                : undefined
            }
          />
          <span className="ec-kbd">↑↓ Enter · Esc</span>
          <button type="button" className="ec-icon-btn" onClick={onClose} aria-label="Закрыть поиск"><EclipseUiIcon name="close" size={20} /></button>
        </div>

        {/* v1.5.23 — filter row: date range + channel select. Виден всегда
            если filters props переданы (нет filters → backward compat). */}
        {filters && onChangeFilters && (
          <details className="ec-search-filter-disclosure">
          <summary>Фильтры <span>{[filters.since, filters.until, filters.channelId].filter(Boolean).length || ""}</span><EclipseUiIcon name="chevron" size={14} /></summary>
          <div className="ec-search-filters" role="group" aria-label="Фильтры">
            <label className="ec-search-filter">
              <span className="ec-search-filter__label">С</span>
              <input
                type="datetime-local"
                value={localDateInput(filters.since)}
                onChange={(e) =>
                  onChangeFilters({
                    ...filters,
                    since: e.target.value
                      ? new Date(e.target.value).toISOString()
                      : null,
                  })
                }
                className="ec-search-filter__input"
                aria-label="Не раньше даты"
              />
            </label>
            <label className="ec-search-filter">
              <span className="ec-search-filter__label">По</span>
              <input
                type="datetime-local"
                value={localDateInput(filters.until)}
                onChange={(e) =>
                  onChangeFilters({
                    ...filters,
                    until: e.target.value
                      ? new Date(e.target.value).toISOString()
                      : null,
                  })
                }
                className="ec-search-filter__input"
                aria-label="Не позже даты"
              />
            </label>
            {channels && channels.length > 0 && (
              <label className="ec-search-filter">
                <span className="ec-search-filter__label">Канал</span>
                <select
                  value={filters.channelId ?? ""}
                  onChange={(e) =>
                    onChangeFilters({
                      ...filters,
                      channelId: e.target.value || null,
                    })
                  }
                  className="ec-search-filter__input"
                  aria-label="Канал"
                >
                  <option value="">все каналы</option>
                  {channels.map((c) => (
                    <option key={c.id} value={c.id}>
                      #{c.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {(filters.since || filters.until || filters.channelId) && (
              <button
                type="button"
                onClick={() =>
                  onChangeFilters({ since: null, until: null, channelId: null })
                }
                className="ec-search-filter__reset"
                title="Сбросить фильтры"
                aria-label="Сбросить фильтры"
              >
                <EclipseUiIcon name="close" size={16} />
              </button>
            )}
          </div>
          </details>
        )}

        {truncated && (
          <div className="ec-search-tabs" role="tablist" aria-label="Тип результатов" onKeyDown={event => {
            if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
            const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
            const current = tabs.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (current + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
            event.preventDefault(); tabs[next]?.focus(); tabs[next]?.click();
          }}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "messages"}
              onClick={() => setTab("messages")}
              className="ec-search-tab"
            >
              Сообщения
              <span className="ec-search-tab__count">{counts.messages}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "actions"}
              onClick={() => setTab("actions")}
              className="ec-search-tab"
            >
              Дела
              <span className="ec-search-tab__count">{counts.actions}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "files"}
              onClick={() => setTab("files")}
              className="ec-search-tab"
            >
              Файлы
              <span className="ec-search-tab__count">{counts.files}</span>
            </button>
            {semanticAvailable && (
              <button
                type="button"
                role="tab"
                aria-selected={tab === "semantic"}
                onClick={() => setTab("semantic")}
                className="ec-search-tab"
                title="Поиск по смыслу, а не по точному совпадению слов"
              >
                Семантика
                <span className="ec-search-tab__count">
                  {tab === "semantic" && semantic.loading
                    ? "…"
                    : counts.semantic}
                </span>
              </button>
            )}
          </div>
        )}

        {quickMatches.length > 0 && (
          <div className={"ec-command-palette" + (truncated ? " is-query" : "")} aria-label="Быстрые переходы">
            <div className="ec-command-palette__head">
              <span>Быстрые переходы</span>
              <span>{query.trim() ? "по запросу" : "основные места"}</span>
            </div>
            <div
              id="ec-command-palette-list"
              className="ec-command-palette__groups"
              role="listbox"
              aria-label="Команды"
            >
              {quickGroups.map((group) => (
                <section
                  className={`ec-command-palette__group${
                    group.key === "recent" ? " ec-command-palette__group--recent" : ""
                  }`}
                  key={group.key}
                >
                  <div className="ec-command-palette__group-title">
                    <span>{group.title}</span>
                    {group.key === "recent" && (
                      <button
                        type="button"
                        className="ec-command-palette__clear"
                        onClick={clearRecentQuickItems}
                        aria-label="Очистить недавние команды"
                      >
                        Очистить
                      </button>
                    )}
                  </div>
                  <div className="ec-command-palette__grid">
                    {group.items.map(({ item, index }) => {
                      const meta = QUICK_KIND_META[item.kind];
                      return (
                        <button
                          id={`ec-command-palette-${item.id}`}
                          key={item.id}
                          ref={(node) => {
                            quickButtonRefs.current[index] = node;
                          }}
                          type="button"
                          role="option"
                          aria-selected={index === activeQuickIndex}
                          className={`ec-command-palette__item ec-command-palette__item--${item.kind}${
                            index === activeQuickIndex ? " is-active" : ""
                          }`}
                          onClick={() => activateQuickItem(item)}
                          onMouseEnter={() => setActiveQuickIndex(index)}
                        >
                          <span className="ec-command-palette__glyph" aria-hidden>
                            <EclipseUiIcon name={item.kind === "settings" ? "settings" : item.kind === "channel" ? "create-channel" : item.kind === "dm" ? "chat" : item.kind === "table" ? "overview" : "arrow"} size={18} />
                          </span>
                          <span className="ec-command-palette__body">
                            <span className="ec-command-palette__label">{item.label}</span>
                            <span className="ec-command-palette__detail">
                              {meta.label} · {item.detail}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
            <div className="ec-command-palette__footer" aria-hidden>
              ↑↓ выбрать · Enter открыть · Esc закрыть
            </div>
          </div>
        )}

        <div className="ec-search-body">
        <div className="ec-search-list" role="tabpanel" aria-label="Результаты поиска" aria-busy={loading} onKeyDown={event => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(".ec-search-hit"));
          if (!rows.length) return;
          const index = rows.indexOf(document.activeElement as HTMLButtonElement);
          if (index < 0) return;
          event.preventDefault();
          const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
          rows[next]?.focus();
        }}>
          {!truncated && quickMatches.length === 0 && (
            <EmptyState
              icon={<EmptySearchIcon />}
              title="Начните печатать"
              hint="Минимум 2 символа. Поиск в сообщениях, задачах и файлах активного пространства."
              compact
            />
          )}
          {truncated && loading && (
            <ConversationState kind="loading" title="Ищем в пространстве…" />
          )}
          {truncated && !loading && error && (
            <ConversationState kind="error" title="Поиск временно недоступен" detail="Запрос и фильтры сохранены. Попробуйте ещё раз." onRetry={onRetry} />
          )}
          {truncated && !loading && !error && tab !== "semantic" && counts[tab] === 0 && (
            <ConversationState kind="empty" title="Совпадений нет" detail="Попробуйте другое слово или расширьте фильтры."
              onRetry={filters && onChangeFilters && (filters.since || filters.until || filters.channelId) ? () => onChangeFilters({ since: null, until: null, channelId: null }) : undefined} actionLabel="Сбросить фильтры" />
          )}

          {truncated && !loading && !error && totalHits > 0 && tab === "messages" && (
            <MessageList
              hits={results.messages}
              query={query}
              onSelect={hit => choosePreview({ kind: "message", hit })}
            />
          )}
          {truncated && !loading && !error && totalHits > 0 && tab === "actions" && (
            <ActionList
              hits={results.actions}
              query={query}
              onSelect={hit => choosePreview({ kind: "action", hit })}
            />
          )}
          {truncated && !loading && !error && totalHits > 0 && tab === "files" && (
            <FileList
              hits={results.files}
              query={query}
              onSelect={hit => choosePreview({ kind: "file", hit })}
            />
          )}
          {truncated && tab === "semantic" && (
            <SemanticList
              hits={semantic.hits}
              memoryHits={semantic.memoryHits}
              loading={semantic.loading}
              error={semantic.error}
              query={query}
              mode={semantic.mode}
              onSelectMemory={onSelectMemory}
              onSelect={(h) =>
                choosePreview({ kind: "message", hit: {
                  // адаптируем под SearchMessageHit shape — все нужные поля есть.
                  // slug не передаётся бэкендом — fallback на channelId (для
                  // onSelectMessage важна только channel.id для навигации).
                  id: h.messageId,
                  parentMessageId: h.parentMessageId,
                  content: h.content,
                  createdAt: h.createdAt,
                  channel: {
                    id: h.channelId,
                    name: h.channelName,
                    slug: h.channelId,
                  },
                  user: {
                    id: h.userId ?? "",
                    displayName: h.displayName ?? "—",
                    avatar: h.avatar,
                  },
                } })
              }
            />
          )}
        </div>
        {preview && <section className="ec-search-preview" aria-label="Просмотр результата">
          <div className="ec-search-preview__head">
            <button type="button" onClick={closePreview}><EclipseUiIcon name="reply" size={16} />К результатам</button>
            <span>#{preview.hit.channel.name}</span>
          </div>
          <h3 ref={previewTitleRef} tabIndex={-1}>{preview.kind === "message" ? preview.hit.user.displayName : preview.kind === "action" ? preview.hit.title : preview.hit.filename}</h3>
          {preview.kind !== "action" && <time dateTime={preview.hit.createdAt}>{formatHitDate(preview.hit.createdAt)}</time>}
          {preview.kind === "message" && <div className="ec-search-preview__text">{highlight(preview.hit.content, query)}</div>}
          {preview.kind === "action" && <>
            <p>{ACTION_TYPE_META[preview.hit.type].label} · {preview.hit.assignee?.displayName ?? "Без ответственного"}</p>
            <div className="ec-search-preview__text">{highlight(preview.hit.description ?? "Описание не добавлено.", query)}</div>
            {preview.hit.dueAt && <p>Срок: {formatHitDate(preview.hit.dueAt)}</p>}
          </>}
          {preview.kind === "file" && <div className="ec-search-preview__file">
            <EclipseUiIcon name="file" size={38} /><p>{humanSize(preview.hit.size)} · {preview.hit.mimeType}</p>
            <p>Откройте исходное сообщение, чтобы посмотреть или скачать файл.</p>
          </div>}
          <button type="button" className="ec-search-preview__open" onClick={() => {
            if (preview.kind === "message") onSelectMessage(preview.hit);
            else if (preview.kind === "action") onSelectAction(preview.hit);
            else onSelectFile(preview.hit);
          }}>{preview.kind === "action" ? "Открыть задачу" : "Показать в переписке"}<EclipseUiIcon name="arrow" size={16} /></button>
        </section>}
        </div>
      </div>
    </div>
  );
}

function SemanticList({
  hits,
  memoryHits,
  loading,
  error,
  query,
  mode,
  onSelectMemory,
  onSelect,
}: {
  hits: SemanticHit[];
  memoryHits: SemanticMemoryHit[];
  loading: boolean;
  error: string | null;
  query: string;
  mode: "hybrid" | "lexical" | null;
  onSelectMemory: (hit: SemanticMemoryHit) => void;
  onSelect: (h: SemanticHit) => void;
}) {
  if (loading) {
    return (
      <p className="ec-search-hint">
        Ищу по смыслу…
      </p>
    );
  }
  if (error) {
    return (
      <p className="ec-search-hint ec-search-hint--error">
        {error}
      </p>
    );
  }
  if (hits.length === 0 && memoryHits.length === 0 && query.trim().length >= 3) {
    return (
      <EmptyState
        icon={<EmptySearchIcon />}
        title="Ничего похожего"
        hint="Семантический поиск ищет по смыслу. Попробуй сформулировать иначе."
        compact
      />
    );
  }
  if (hits.length === 0 && memoryHits.length === 0) {
    return (
      <p className="ec-search-hint">
        Введи хотя бы 3 символа.
      </p>
    );
  }
  return (
    <div className="ec-search-results">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          padding: "0 var(--ec-space-2) var(--ec-space-1)",
          color: "var(--ec-text-dim)",
          fontSize: "var(--ec-text-2xs)",
        }}
      >
        <span>Источники ранжируются по смыслу и подтверждённой памяти</span>
        <span style={{ color: mode === "hybrid" ? "var(--ec-status-ai)" : "var(--ec-status-warn)" }}>
          {mode === "hybrid" ? "HYBRID" : "LEXICAL FALLBACK"}
        </span>
      </div>
      {memoryHits.length > 0 && (
        <section aria-label="Результаты из памяти">
          <div className="ec-search-semantic-section">Память · {memoryHits.length}</div>
          {memoryHits.map((hit) => (
            <button
              key={hit.memoryId}
              type="button"
              onClick={() => onSelectMemory(hit)}
              className="ec-search-hit ec-search-hit--memory"
            >
              <span className="ec-search-memory-kind" aria-hidden>
                {hit.kind.slice(0, 1)}
              </span>
              <span style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                <span style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                  <strong style={{ color: "var(--ec-text-strong)", fontSize: "var(--ec-text-sm)" }}>
                    {hit.title}
                  </strong>
                  <span style={{ color: "var(--ec-text-dim)", fontSize: "var(--ec-text-2xs)" }}>
                    {hit.channelName ? `#${hit.channelName}` : "память пространства"}
                  </span>
                </span>
                {hit.content && (
                  <span
                    style={{
                      color: "var(--ec-text-muted)",
                      fontSize: "var(--ec-text-sm)",
                      overflow: "hidden",
                      display: "-webkit-box",
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: "vertical",
                    }}
                  >
                    {hit.content}
                  </span>
                )}
                <span style={{ color: "var(--ec-accent)", fontSize: "var(--ec-text-2xs)" }}>
                  {hit.sourceMessageId
                    ? "Открыть исходное сообщение →"
                    : hit.actionItemId
                      ? "Открыть связанное дело →"
                      : "Открыть запись памяти →"}
                </span>
              </span>
              <span className="ec-search-score" title={`${hit.matchMode} relevance ${hit.score.toFixed(3)}`}>
                {(hit.score * 100).toFixed(0)}%
              </span>
            </button>
          ))}
        </section>
      )}
      {hits.length > 0 && (
        <div className="ec-search-semantic-section">Сообщения · {hits.length}</div>
      )}
      {hits.map((h) => (
        <button
          key={h.messageId}
          type="button"
          onClick={() => onSelect(h)}
          className="ec-search-hit"
        >
          <Avatar url={h.avatar} name={h.displayName ?? "?"} size={28} />
          <span
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 2,
              minWidth: 0,
            }}
          >
            <span style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
              <strong
                style={{
                  color: "var(--ec-text-strong)",
                  fontSize: "var(--ec-text-sm)",
                }}
              >
                {h.displayName ?? "—"}
              </strong>
              <span
                style={{
                  color: "var(--ec-text-dim)",
                  fontSize: "var(--ec-text-2xs)",
                }}
              >
                в{" "}
                <span style={{ color: "var(--ec-accent)" }}>
                  #{h.channelName}
                </span>
              </span>
              <span
                style={{
                  marginLeft: "auto",
                  fontSize: "0.62rem",
                  fontWeight: 700,
                  color: "var(--ec-accent)",
                  padding: "0 6px",
                  borderRadius: "var(--ec-radius-full)",
                  background: "var(--ec-accent-soft)",
                  border: "1px solid var(--ec-border-accent)",
                }}
                title={`relevance ${h.score.toFixed(3)}`}
              >
                {(h.score * 100).toFixed(0)}%
              </span>
            </span>
            <span
              style={{
                color: "var(--ec-text-muted)",
                fontSize: "var(--ec-text-sm)",
                overflow: "hidden",
                display: "-webkit-box",
                WebkitLineClamp: 2,
                WebkitBoxOrient: "vertical",
              }}
            >
              {h.content}
            </span>
          </span>
          <time
            dateTime={h.createdAt}
            style={{
              fontFamily: "var(--ec-font-mono)",
              fontSize: "var(--ec-text-2xs)",
              color: "var(--ec-text-dim)",
              whiteSpace: "nowrap",
            }}
          >
            {formatHitDate(h.createdAt)}
          </time>
        </button>
      ))}
    </div>
  );
}

function MessageList({
  hits,
  query,
  onSelect,
}: {
  hits: SearchMessageHit[];
  query: string;
  onSelect: (h: SearchMessageHit) => void;
}) {
  if (hits.length === 0) return null;
  return (
    <div className="ec-search-results">
      {hits.map((h) => (
        <button
          key={h.id}
          type="button"
          onClick={() => onSelect(h)}
          className="ec-search-hit"
        >
          <Avatar url={h.user.avatar} name={h.user.displayName} size={28} />
          <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
            <span style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
              <strong style={{ color: "var(--ec-text-strong)", fontSize: "var(--ec-text-sm)" }}>
                {h.user.displayName}
              </strong>
              <span style={{ color: "var(--ec-text-dim)", fontSize: "var(--ec-text-2xs)" }}>
                в <span style={{ color: "var(--ec-accent)" }}>#{h.channel.name}</span>
              </span>
            </span>
            <span
              style={{
                color: "var(--ec-text-muted)",
                fontSize: "var(--ec-text-sm)",
                overflow: "hidden",
                display: "-webkit-box",
                WebkitLineClamp: 2,
                WebkitBoxOrient: "vertical",
              }}
            >
              {highlight(h.content, query)}
            </span>
          </span>
          <time
            dateTime={h.createdAt}
            style={{
              fontFamily: "var(--ec-font-mono)",
              fontSize: "var(--ec-text-2xs)",
              color: "var(--ec-text-dim)",
              whiteSpace: "nowrap",
            }}
          >
            {formatHitDate(h.createdAt)}
          </time>
        </button>
      ))}
    </div>
  );
}

function ActionList({
  hits,
  query,
  onSelect,
}: {
  hits: SearchActionHit[];
  query: string;
  onSelect: (h: SearchActionHit) => void;
}) {
  if (hits.length === 0) return null;
  return (
    <div className="ec-search-results">
      {hits.map((h) => {
        const meta = ACTION_TYPE_META[h.type];
        const done = h.status === "DONE";
        return (
          <button
            key={h.id}
            type="button"
            onClick={() => onSelect(h)}
            className="ec-search-hit"
          >
            <span
              aria-hidden
              style={{
                width: 28,
                height: 28,
                display: "grid",
                placeItems: "center",
                borderRadius: "var(--ec-radius-sm)",
                background: "var(--ec-surface-2)",
                color: meta.color,
                fontFamily: "var(--ec-font-mono)",
              }}
            >
              <EclipseUiIcon name={ACTION_KIND[h.type].icon} size={19} />
            </span>
            <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
              <span style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                <strong
                  style={{
                    color: done ? "var(--ec-text-dim)" : "var(--ec-text-strong)",
                    fontSize: "var(--ec-text-sm)",
                    textDecoration: done ? "line-through" : "none",
                  }}
                >
                  {highlight(h.title, query)}
                </strong>
                <span style={{ color: meta.color, fontSize: "var(--ec-text-2xs)" }}>
                  {meta.label}
                </span>
                {done && (
                  <span style={{ color: "var(--ec-status-exec)", fontSize: "var(--ec-text-2xs)" }}>
                    ✓
                  </span>
                )}
              </span>
              {h.description && (
                <span
                  style={{
                    color: "var(--ec-text-muted)",
                    fontSize: "var(--ec-text-2xs)",
                    overflow: "hidden",
                    display: "-webkit-box",
                    WebkitLineClamp: 2,
                    WebkitBoxOrient: "vertical",
                  }}
                >
                  {highlight(h.description, query)}
                </span>
              )}
              <span
                style={{
                  color: "var(--ec-text-dim)",
                  fontSize: "var(--ec-text-2xs)",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  flexWrap: "wrap",
                }}
              >
                <span style={{ color: "var(--ec-accent)" }}>#{h.channel.name}</span>
                {h.assignee && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
                    <Avatar url={h.assignee.avatar} name={h.assignee.displayName} size={14} />
                    {h.assignee.displayName}
                  </span>
                )}
                {h.dueAt && <span>до {formatHitDate(h.dueAt)}</span>}
              </span>
            </span>
            <span />
          </button>
        );
      })}
    </div>
  );
}

function FileList({
  hits,
  query,
  onSelect,
}: {
  hits: SearchFileHit[];
  query: string;
  onSelect: (h: SearchFileHit) => void;
}) {
  const { selector } = useAttachmentAccess(hits.some(hit => hit.mimeType.startsWith("image/") && needsAttachmentSession(hit)));
  if (hits.length === 0) return null;
  return (
    <div className="ec-search-results">
      {hits.map((h) => {
        const isImage = h.mimeType.startsWith("image/");
        const previewUrl = isImage ? attachmentSource(h, selector, true) : null;
        return (
          <button
            key={h.id}
            type="button"
            onClick={() => onSelect(h)}
            className="ec-search-hit"
          >
            <span
              aria-hidden
              style={{
                width: 28,
                height: 28,
                display: "grid",
                placeItems: "center",
                borderRadius: "var(--ec-radius-sm)",
                background: "var(--ec-surface-2)",
                color: "var(--ec-accent)",
                overflow: "hidden",
              }}
            >
              {previewUrl ? (
                <img
                  src={previewUrl}
                  alt=""
                  style={{ width: "100%", height: "100%", objectFit: "cover" }}
                />
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                  <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                </svg>
              )}
            </span>
            <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
              <span style={{ color: "var(--ec-text-strong)", fontSize: "var(--ec-text-sm)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {highlight(h.filename, query)}
              </span>
              <span style={{ color: "var(--ec-text-dim)", fontSize: "var(--ec-text-2xs)", display: "flex", gap: 6 }}>
                <span style={{ color: "var(--ec-accent)" }}>#{h.channel.name}</span>
                <span>{humanSize(h.size)}</span>
                <span>{h.mimeType.split("/")[1] ?? h.mimeType}</span>
              </span>
            </span>
            <time
              dateTime={h.createdAt}
              style={{
                fontFamily: "var(--ec-font-mono)",
                fontSize: "var(--ec-text-2xs)",
                color: "var(--ec-text-dim)",
                whiteSpace: "nowrap",
              }}
            >
              {formatHitDate(h.createdAt)}
            </time>
          </button>
        );
      })}
    </div>
  );
}
