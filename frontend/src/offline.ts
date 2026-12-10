import { useSyncExternalStore } from 'react';

/**
 * Whether the backend can be reached. Set by the browser's online/offline
 * events and by every API call: a response of any kind means online, a request
 * that never got a response means offline.
 */
let offline = typeof navigator !== 'undefined' && navigator.onLine === false;
const listeners = new Set<() => void>();
export const BACK_ONLINE_EVENT = 'customerly-back-online';

function set(value: boolean) {
  if (offline === value) return;
  offline = value;
  listeners.forEach(listener => listener());
  if (!value && typeof window !== 'undefined') window.dispatchEvent(new Event(BACK_ONLINE_EVENT));
}
export const markOffline = () => set(true);
export const markOnline = () => set(false);
export const isOffline = () => offline;

if (typeof window !== 'undefined') {
  window.addEventListener('offline', markOffline);
  window.addEventListener('online', markOnline);
}

function subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** True while the backend cannot be reached. */
export function useOffline() { return useSyncExternalStore(subscribe, isOffline, isOffline); }
