import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { SourceWorkspaceRoute } from '../pages/SourceWorkspace';
import { BatchPage } from '../pages/Uploads';
import { recallBatchPage, rememberBatchPage } from '../pageCache';

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), upload: vi.fn() } }));
vi.mock('../connection', () => ({ useConnection: () => ({ api, connected: true }) }));
afterEach(() => { vi.clearAllMocks(); });

const batch = { id: 'batch', source_id: 's', status: 'uploaded', revision: 0, files: [], report: {}, segmentation: {}, created_at: '2026-12-10',
  activity: { stage: null, operation_id: null, run_state: 'finished', counts: { pending: 0, running: 0, completed: 0, failed: 0 } } };
const DETAIL = '/api/ingestion/batches/batch/';

function backend(path: string) {
  if (path === DETAIL) return Promise.resolve(batch);
  if (path.includes('/events/')) return Promise.resolve({ results: [], next_after: 0 });
  if (path.includes('/status/')) return Promise.resolve({ ...batch });
  if (path.startsWith('/api/ingestion/batches/?')) return Promise.resolve({ count: 1, limit: 20, offset: 0, results: [batch] });
  if (path.startsWith('/api/ingestion/sources/')) return Promise.resolve({ sources: [{ id: 's', namespace: 'shop', name: 'Shop', currency: 'GBP', analytics_profile: 'retail' }] });
  return Promise.resolve({ targets: [] });
}
const detailCalls = () => api.get.mock.calls.filter(([path]) => path === DETAIL).length;

it('switching stage tabs keeps the loaded batch instead of downloading it again', async () => {
  api.get.mockImplementation(backend);
  let navigate: NavigateFunction = () => {};
  const Nav = () => { navigate = useNavigate(); return null; };
  render(<MemoryRouter initialEntries={['/sources/s/mapping']}><Nav /><Routes><Route path="/sources/:sourceId/:view" element={<SourceWorkspaceRoute />} /></Routes></MemoryRouter>);
  await screen.findByRole('button', { name: 'Start mapping' });
  expect(detailCalls()).toBe(1);
  await act(async () => { navigate('/sources/s/preprocessing'); });
  await screen.findByRole('heading', { level: 1, name: 'Preprocessing' });
  await act(async () => { navigate('/sources/s/mapping'); });
  await screen.findByRole('button', { name: 'Start mapping' });
  expect(detailCalls()).toBe(1);
});

it('an unknown stage tab redirects to the uploaded files tab', async () => {
  api.get.mockImplementation(backend);
  render(<MemoryRouter initialEntries={['/sources/s/nonsense']}><Routes><Route path="/sources/:sourceId/:view" element={<SourceWorkspaceRoute />} /></Routes></MemoryRouter>);
  await screen.findByRole('heading', { level: 1, name: 'Uploaded files' });
});

it('reopening a recently loaded batch shows it at once and still refreshes it', async () => {
  api.get.mockImplementation(backend);
  const page = () => render(<MemoryRouter><BatchPage view="mapping" batchId="batch" /></MemoryRouter>);
  const first = page();
  await screen.findByRole('button', { name: 'Start mapping' });
  await waitFor(() => expect(recallBatchPage('batch')).not.toBeNull());
  first.unmount();
  api.get.mockClear();
  api.get.mockImplementation((path: string) => path === DETAIL ? new Promise(() => {}) : backend(path));
  page();
  // Shown from memory while the fresh request is still pending.
  expect(screen.getByRole('button', { name: 'Start mapping' })).toBeInTheDocument();
  expect(screen.queryByText('Loading mapping…')).not.toBeInTheDocument();
  await waitFor(() => expect(detailCalls()).toBe(1));
});

it('keeps only the most recent batch pages', () => {
  for (let i = 0; i < 7; i++) rememberBatchPage(`b${i}`, { i });
  expect(recallBatchPage('b0')).toBeNull();
  expect(recallBatchPage('b1')).toBeNull();
  expect(recallBatchPage('b6')).toEqual({ i: 6 });
});
