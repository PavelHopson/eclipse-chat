import { useEffect, useState } from "react";
import { apiJson, apiPath } from "../lib/api";
import { assertDisplayedIdentity, AUTH_STATE_EVENT, AUTH_STATE_KEY, captureDisplayedAuth, type AuthIdentity } from "../lib/storage";

type FileRef = { id: string; url: string; thumbnailUrl?: string | null };
type Access = { selector: string | null; failed: boolean; signedOut?: boolean };
const waiting: Access = { selector: null, failed: false };
const signedOut: Access = { selector: null, failed: true, signedOut: true };
const unavailable: Access = { selector: null, failed: true };

// Local drafts and the offline workspace demo do not have a database row.
export function needsAttachmentSession(file: FileRef): boolean {
  return !/^(?:blob:|data:)/i.test(file.url) &&
    !(import.meta.env.DEV && file.url.startsWith(import.meta.env.BASE_URL + "@fs/"));
}

export function attachmentSource(file: FileRef, selector: string | null, thumbnail = false): string | null {
  if (!needsAttachmentSession(file)) return file.url;
  if (!selector || !/^[A-Za-z0-9_-]{22}$/.test(selector) || !/^[A-Za-z0-9_-]+$/.test(file.id)) return null;
  const variant = thumbnail && file.thumbnailUrl ? "&variant=thumbnail" : "";
  return apiPath(`api/attachments/${encodeURIComponent(file.id)}/content?mediaSessionId=${selector}${variant}`);
}

// One in-flight bootstrap and renewal timer per displayed account, regardless
// of the number of messages. Only the non-secret selector enters media URLs.
const subscribers = new Set<(value: Access) => void>();
let state = waiting;
let owner: AuthIdentity | null = null;
let pending: AbortController | null = null;
let renewAt = 0;
let timer: number | undefined;
let confirmedAt: string | undefined;

function publish(next: Access) {
  state = next;
  for (const receive of subscribers) receive(next);
}
function invalidate() {
  pending?.abort();
  pending = null;
  window.clearTimeout(timer);
  renewAt = 0;
  confirmedAt = undefined;
  publish(waiting);
}

async function bootstrap() {
  const identity = owner;
  if (!identity || !subscribers.size || pending) return;
  const controller = new AbortController();
  pending = controller;
  const timeout = window.setTimeout(() => controller.abort(), 15_000);
  if (state.failed) publish(waiting);
  try {
    assertDisplayedIdentity(identity);
    const options = { signal: controller.signal, credentials: "same-origin", cache: "no-store", redirect: "error" } as const;
    // A GET may refresh expired access using the existing cross-tab lock.
    // Never replay the session POST or use the previous refresh token.
    await apiJson("/api/auth/me", options);
    if (pending !== controller) return;
    assertDisplayedIdentity(identity);
    const { account } = captureDisplayedAuth();
    if (!account?.refreshToken || account.refreshAttempt) throw new Error("Session unavailable");
    const result = await apiJson<{ mediaSessionId: string }>("/api/auth/media-session", {
      ...options, method: "POST", body: JSON.stringify({ refreshToken: account.refreshToken }),
    });
    if (pending !== controller) return;
    assertDisplayedIdentity(identity);
    if (captureDisplayedAuth().account?.refreshToken !== account.refreshToken ||
        typeof result.mediaSessionId !== "string" || !/^[A-Za-z0-9_-]{22}$/.test(result.mediaSessionId)) {
      throw new Error("Media session changed");
    }
    const next = result.mediaSessionId;
    // HttpOnly cookie lifetime is 15 minutes. A renewal with an unchanged
    // selector should not replace a playing media element.
    confirmedAt = account.updatedAt;
    renewAt = Date.now() + 12 * 60_000;
    scheduleRenewal();
    if (state.selector !== next) publish({ selector: next, failed: false });
  } catch {
    if (pending === controller) publish(unavailable);
  } finally {
    window.clearTimeout(timeout);
    if (pending === controller) pending = null;
  }
}

function scheduleRenewal() {
  window.clearTimeout(timer);
  timer = window.setTimeout(bootstrap, Math.max(0, renewAt - Date.now()));
}

function resume() {
  if (document.visibilityState !== "hidden" && (state.failed || Date.now() >= renewAt)) void bootstrap();
}
function authChanged() {
  if (!owner) return;
  try {
    assertDisplayedIdentity(owner);
    const { account } = captureDisplayedAuth();
    if (account && !account.refreshAttempt && account.updatedAt !== confirmedAt) void bootstrap();
  } catch {
    owner = null;
    invalidate();
    publish(signedOut);
  }
}
function otherTab(event: StorageEvent) {
  if (event.key === AUTH_STATE_KEY || event.key === null) authChanged();
}

export function useAttachmentAccess(required: boolean) {
  const [access, setAccess] = useState<Access>(waiting);
  useEffect(() => {
    if (!required) { setAccess(waiting); return; }
    if (!subscribers.size) {
      // Reuse a still-current selector between rooms, never across an account
      // switch or token rotation. No credentials or file bytes are cached here.
      try {
        const { identity, account } = captureDisplayedAuth();
        if (!account) throw new Error("Missing session");
        if (owner?.accountId !== identity.accountId || owner?.revision !== identity.revision ||
            owner?.generation !== identity.generation || account.refreshAttempt ||
            confirmedAt !== account.updatedAt || Date.now() >= renewAt) invalidate();
        owner = identity;
      } catch {
        owner = null;
        invalidate();
        setAccess(signedOut);
        return;
      }
      window.addEventListener(AUTH_STATE_EVENT, authChanged);
      window.addEventListener("storage", otherTab);
      window.addEventListener("online", resume);
      document.addEventListener("visibilitychange", resume);
    }
    subscribers.add(setAccess);
    setAccess(state);
    if (state === waiting) void bootstrap();
    else if (subscribers.size === 1 && state.selector) scheduleRenewal();
    return () => {
      subscribers.delete(setAccess);
      if (subscribers.size) return;
      window.clearTimeout(timer);
      if (pending || !state.selector) {
        owner = null;
        invalidate();
      }
      window.removeEventListener(AUTH_STATE_EVENT, authChanged);
      window.removeEventListener("storage", otherTab);
      window.removeEventListener("online", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [required]);
  return { ...access, retry: bootstrap };
}
