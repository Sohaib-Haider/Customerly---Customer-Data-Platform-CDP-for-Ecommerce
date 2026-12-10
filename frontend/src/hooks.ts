import { useCallback, useEffect, useRef, useState } from 'react';
import { useConnection } from './connection';
import { registerPageCache, remember } from './pageCache';
import { NetworkError } from './api';
import { BACK_ONLINE_EVENT } from './offline';

const OFFLINE_NOT_LOADED = "You're offline and this page hasn't been loaded yet. It will load when the connection is back.";

/**
 * Responses shared by every component that asks for the same path, e.g. the
 * source list and the mapping target catalog. A shared entry is reused for
 * `SHARED_TTL_MS`; `refresh()` always fetches again and updates every reader.
 */
const SHARED_TTL_MS = 5 * 60 * 1000;
const shared = new Map<string, { data: unknown; at: number }>();
const SHARED_EVENT = 'customerly-shared-resource';

function publish(path: string, data: unknown) {
  shared.set(path, { data, at: Date.now() });
  window.dispatchEvent(new CustomEvent(SHARED_EVENT, { detail: path }));
}

/**
 * Last responses shown again instantly when a page comes back, always
 * followed by a fresh fetch; also what is shown while offline. On by default
 * (`keep: false` opts out). Bounded, and cleared with the sign-in.
 */
const KEPT_MAX = 150;
const kept = new Map<string, unknown>();
registerPageCache(() => { shared.clear(); kept.clear(); });

/** Forget shared responses (all, or those whose path starts with `prefix`). */
export function invalidateShared(prefix = '') {
  for (const key of [...shared.keys()]) if (key.startsWith(prefix)) shared.delete(key);
}

/** A shared response however old it is: shown at once while a stale one refreshes, and while offline. */
function last<T>(path: string | null): T | null {
  return path ? (shared.get(path)?.data as T | undefined) ?? null : null;
}

function fresh<T>(path: string | null): T | null {
  if (!path) return null;
  const entry = shared.get(path);
  return entry && Date.now() - entry.at < SHARED_TTL_MS ? entry.data as T : null;
}

/**
 * Fetch a JSON resource.
 *
 * Data from the current path is kept while it refreshes (no flash back to a
 * loading state); it is cleared only when the path itself changes. `loading`
 * is true only while there is nothing to show yet; `refreshing` covers
 * background reloads.
 */
export function useResource<T>(path: string | null, poll = 0, options: { shared?: boolean; keep?: boolean } = {}) {
  const { api, connected } = useConnection();
  const sharedMode = !!options.shared; const keepMode = !sharedMode && options.keep !== false;
  const initial = (key: string | null) => sharedMode ? last<T>(key) : keepMode && key ? (kept.get(key) as T | undefined) ?? null : null;
  const [state, setState] = useState<{ path: string | null; data: T | null }>(() => ({ path, data: initial(path) }));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const forced = useRef(false);
  const shown = useRef<T | null>(null);
  const refresh = useCallback(() => { forced.current = true; setVersion(value => value + 1); }, []);

  useEffect(() => {
    window.addEventListener('predictions-updated', refresh);
    window.addEventListener(BACK_ONLINE_EVENT, refresh);
    return () => { window.removeEventListener('predictions-updated', refresh); window.removeEventListener(BACK_ONLINE_EVENT, refresh); };
  }, [refresh]);

  useEffect(() => {
    if (!sharedMode || !path) return;
    const onShared = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== path) return;
      const entry = shared.get(path);
      if (entry) setState({ path, data: entry.data as T });
    };
    window.addEventListener(SHARED_EVENT, onShared);
    return () => window.removeEventListener(SHARED_EVENT, onShared);
  }, [path, sharedMode]);

  useEffect(() => {
    setState(current => current.path === path ? current : { path, data: initial(path) });
    setError(null);
    if (!path || !connected) { setBusy(false); if (!connected) setState({ path, data: null }); return; }
    const controller = new AbortController(); let stopped = false; let timer: ReturnType<typeof setTimeout>;
    const explicit = forced.current; forced.current = false;
    async function load() {
      setBusy(true);
      try {
        const result = await api.get<T>(path!, controller.signal);
        if (!stopped) { setState({ path, data: result }); setError(null); if (sharedMode) publish(path!, result); if (keepMode) remember(kept, path!, result, KEPT_MAX); }
      } catch (e) {
        if (stopped || (e instanceof DOMException && e.name === 'AbortError')) return;
        // Offline: keep showing what was loaded (the app shows one offline banner) instead of an error.
        if (e instanceof NetworkError) setError(shown.current !== null ? null : OFFLINE_NOT_LOADED);
        else setError((e as Error).message);
      }
      finally { if (!stopped) { setBusy(false); if (poll) timer = setTimeout(load, poll); } }
    }
    if (sharedMode && !explicit && !poll && fresh<T>(path)) setBusy(false);
    else void load();
    return () => { stopped = true; controller.abort(); clearTimeout(timer); };
  }, [api, connected, path, poll, version, sharedMode, keepMode]);

  const data = state.path === path ? state.data : initial(path);
  shown.current = data;
  return { data, error, loading: busy && data === null, refreshing: busy, refresh };
}

export function useDebounced<T>(value: T, delay = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => { const timer = setTimeout(() => setDebounced(value), delay); return () => clearTimeout(timer); }, [value, delay]);
  return debounced;
}
