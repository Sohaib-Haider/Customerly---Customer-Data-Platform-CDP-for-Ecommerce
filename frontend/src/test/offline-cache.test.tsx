import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const get = vi.fn();
const api = { get, post: vi.fn(), request: vi.fn(), upload: vi.fn(), download: vi.fn() };
vi.mock('../connection', () => ({ useConnection: () => ({ api, connected: true, expired: false, modal: false, open: vi.fn(), close: vi.fn() }) }));

import { ApiClient, NetworkError } from '../api';
import { useResource } from '../hooks';
import { BACK_ONLINE_EVENT, isOffline, markOnline } from '../offline';

beforeEach(() => { get.mockReset(); });
afterEach(() => { markOnline(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('shows a page visited before instantly when you come back, then refreshes it quietly', async () => {
  get.mockResolvedValueOnce({ count: 1 });
  const first = renderHook(() => useResource<{ count: number }>('/api/customers/'));
  await waitFor(() => expect(first.result.current.data).toEqual({ count: 1 }));
  first.unmount();

  let resolve!: (value: unknown) => void;
  get.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const again = renderHook(() => useResource<{ count: number }>('/api/customers/'));
  expect(again.result.current.data).toEqual({ count: 1 });
  expect(again.result.current.loading).toBe(false);
  await act(async () => resolve({ count: 2 }));
  await waitFor(() => expect(again.result.current.data).toEqual({ count: 2 }));
});

it('offline, keeps showing the last loaded data with no error', async () => {
  get.mockResolvedValueOnce({ count: 1 });
  const first = renderHook(() => useResource('/api/audiences/'));
  await waitFor(() => expect(first.result.current.data).toEqual({ count: 1 }));
  first.unmount();

  get.mockRejectedValueOnce(new NetworkError());
  const offline = renderHook(() => useResource('/api/audiences/'));
  await waitFor(() => expect(offline.result.current.refreshing).toBe(false));
  expect(offline.result.current.data).toEqual({ count: 1 });
  expect(offline.result.current.error).toBeNull();
});

it('offline, a page never loaded says so instead of a backend error', async () => {
  get.mockRejectedValueOnce(new NetworkError());
  const { result } = renderHook(() => useResource('/api/never-opened/'));
  await waitFor(() => expect(result.current.error).toMatch(/offline and this page hasn't been loaded yet/));
  expect(result.current.data).toBeNull();
});

it('shows shared data older than five minutes at once while it refreshes', async () => {
  get.mockResolvedValueOnce({ value: 1 });
  const first = renderHook(() => useResource('/api/kpis/churn_rate/', 0, { shared: true }));
  await waitFor(() => expect(first.result.current.data).toEqual({ value: 1 }));
  first.unmount();

  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 6 * 60 * 1000);
  get.mockImplementationOnce(() => new Promise(() => {}));
  const again = renderHook(() => useResource('/api/kpis/churn_rate/', 0, { shared: true }));
  expect(again.result.current.data).toEqual({ value: 1 });
  expect(again.result.current.loading).toBe(false);
  expect(get).toHaveBeenCalledTimes(2);
});

it('the API client marks the app offline when no response comes back, and online again on the next response', async () => {
  const client = new ApiClient('token');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')));
  await expect(client.get('/api/thing/')).rejects.toBeInstanceOf(NetworkError);
  expect(isOffline()).toBe(true);

  const backOnline = vi.fn(); window.addEventListener(BACK_ONLINE_EVENT, backOnline);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 })));
  await expect(client.get('/api/thing/')).resolves.toEqual({ ok: true });
  expect(isOffline()).toBe(false);
  expect(backOnline).toHaveBeenCalledTimes(1);
  window.removeEventListener(BACK_ONLINE_EVENT, backOnline);
});
