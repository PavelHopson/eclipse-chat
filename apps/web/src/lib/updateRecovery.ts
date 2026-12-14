function normalizedScopeUrl(origin: string, baseUrl: string): string | null {
  try {
    const scope = new URL(baseUrl, origin);
    scope.hash = "";
    scope.search = "";
    if (!scope.pathname.endsWith("/")) scope.pathname += "/";
    return scope.href;
  } catch {
    return null;
  }
}

/**
 * Update recovery must never unregister a worker owned by another product on
 * the shared app.star-crm.ru origin. Eclipse registers exactly at BASE_URL.
 */
export function isEclipseServiceWorkerScope(
  registrationScope: string,
  origin: string,
  baseUrl: string,
): boolean {
  const expected = normalizedScopeUrl(origin, baseUrl);
  // The browser already serializes registration.scope. A different prefix
  // (even without the final slash) or query can belong to another worker.
  return expected !== null && registrationScope === expected;
}

// Keep the banner independent of the lazy-loaded voice client.
const calls = new Set<symbol>();
export function holdUpdateForCall(): () => void {
  const call = Symbol();
  calls.add(call);
  return () => { calls.delete(call); };
}

export function hasActiveCall(): boolean {
  return calls.size > 0;
}

/** Registration and cache ownership both use the same BASE_URL scope as main.tsx. */
export async function reloadAfterChatWorkerReset(options: {
  baseUrl: string;
  documentUrl: string;
  getServiceWorker: () => ServiceWorkerContainer | undefined;
  getCacheStorage: () => CacheStorage | undefined;
  canReset?: () => boolean;
  reload: () => void;
}): Promise<void> {
  try {
    const scope = new URL(options.baseUrl, options.documentUrl);
    if (!scope.pathname.endsWith("/")) scope.pathname += "/";
    const script = new URL("sw.js", scope);
    if (scope.origin !== new URL(options.documentUrl).origin || script.origin !== scope.origin) return;

    try {
      const serviceWorker = options.getServiceWorker();
      const registrations = serviceWorker ? await serviceWorker.getRegistrations() : [];
      const owned = registrations.filter((registration) => {
        if (!isEclipseServiceWorkerScope(registration.scope, options.documentUrl, options.baseUrl)) return false;
        const workers = [registration.active, registration.waiting, registration.installing].filter(
          (worker): worker is ServiceWorker => worker !== null,
        );
        return workers.length > 0 && workers.every((worker) => worker.scriptURL === script.href);
      });
      if (options.canReset && !options.canReset()) return;
      await Promise.allSettled(owned.map(async (registration) => registration.unregister()));
    } catch {
      // Cache cleanup and reload are independent of worker registration errors.
    }

    try {
      const storage = options.getCacheStorage();
      if (storage) {
        const prefix = `eclipse-chat-${encodeURIComponent(scope.pathname)}-v`;
        const names = await storage.keys();
        const owned = names.filter((name) =>
          name.startsWith(prefix) && /^\d+\.\d+\.\d+-(?:shell|assets)$/.test(name.slice(prefix.length)),
        );
        if (options.canReset && !options.canReset()) return;
        await Promise.allSettled(owned.map(async (name) => storage.delete(name)));
      }
    } catch {
      // Legacy eclipse-v* caches have no reliable owner and must not be deleted.
    }
  } catch {
    // Invalid base URLs do not prevent a normal reload.
  } finally {
    if (!options.canReset || options.canReset()) options.reload();
  }
}