import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { ConnectionProvider, useConnection } from '../connection';
import { recallBatchPage, rememberBatchPage } from '../pageCache';

const wrapper = ({ children }: { children: ReactNode }) => <ConnectionProvider>{children}</ConnectionProvider>;

it('signing out forgets cached pages so the next account never sees them', () => {
  const { result } = renderHook(() => useConnection(), { wrapper });
  rememberBatchPage('batch', { secret: true });
  act(() => result.current.disconnect());
  expect(recallBatchPage('batch')).toBeNull();
});

it('connecting with a different token forgets cached pages', async () => {
  vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response(JSON.stringify({ sources: [] }), { status: 200 }))));
  const { result } = renderHook(() => useConnection(), { wrapper });
  rememberBatchPage('batch', { secret: true });
  await act(() => result.current.connect('another-token'));
  expect(recallBatchPage('batch')).toBeNull();
  expect(result.current.connected).toBe(true);
  vi.unstubAllGlobals();
});
