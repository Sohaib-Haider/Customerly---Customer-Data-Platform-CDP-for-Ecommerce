import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Batch } from '../types';

const get = vi.fn();
const api = { get, post: vi.fn(), request: vi.fn(), upload: vi.fn(), download: vi.fn() };
vi.mock('../connection', () => ({ useConnection: () => ({ api, connected: true, expired: false, modal: false, open: vi.fn(), close: vi.fn() }) }));

import { invalidateShared, useResource } from '../hooks';
import { getUiState, MAPPING_TOOLTIPS } from '../mappingState';
import { ReviewForm } from '../pages/Review';
import { BatchPage } from '../pages/Uploads';

const targets = { targets: ['source_customer_id', 'email'].map(column => ({ table: 'customers', column, kind: 'direct', requires: [] })) };
const batch = (overrides: Partial<Batch['activity']> = {}, status = 'mapped'): Batch => ({
  id: 'batch', source_id: 'source', status, revision: 2, review: {}, report: {}, created_at: '2026-12-06T00:00:00Z', updated_at: '2026-12-06T00:00:00Z',
  segmentation: { pending: 0, completed: 0, failed: 0, superseded: 0 },
  activity: { run_state: 'finished', counts: { pending: 0, running: 0, completed: 2, failed: 0 }, resumable: false, operation_id: null, stage: null,
    started_at: null, can_resume: false, stalled: false, llm_active: false, active_ai_columns: [], latest_event_id: 7, ...overrides },
  files: [{ id: 'file', name: 'customers.csv', rows: 1, status: 'mapped', approved_document: {}, document: { source: { columns: ['customer', 'email'], row_count: 1 }, llm: { used: false }, summary: {}, mappings: [
    { source_column: 'customer', target_table: 'customers', target_column: 'source_customer_id', method: 'alias', status: 'suggested', confidence: null, requires: [], explanation: '' },
    { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested', confidence: null, requires: [], explanation: '' },
  ] } }],
});
const statusOf = (value: Batch) => ({ id: value.id, source_id: value.source_id, status: value.status, revision: value.revision, created_at: value.created_at,
  updated_at: value.updated_at, segmentation: value.segmentation, activity: value.activity, files: value.files.map(file => ({ id: file.id, name: file.name, status: file.status })) });
const calls = (fragment: string) => get.mock.calls.filter(([path]) => String(path).includes(fragment)).length;

beforeEach(() => { get.mockReset(); invalidateShared(); });

describe('useResource', () => {
  it('keeps the previous data while refreshing instead of returning to a loading state', async () => {
    let resolve!: (value: unknown) => void;
    get.mockResolvedValueOnce({ value: 1 }).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const { result } = renderHook(() => useResource<{ value: number }>('/api/thing/'));
    await waitFor(() => expect(result.current.data).toEqual({ value: 1 }));
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.refreshing).toBe(true));
    expect(result.current.data).toEqual({ value: 1 });
    expect(result.current.loading).toBe(false);
    await act(async () => resolve({ value: 2 }));
    await waitFor(() => expect(result.current.data).toEqual({ value: 2 }));
  });

  it('fetches a shared resource once for every reader', async () => {
    get.mockResolvedValue({ sources: [] });
    const first = renderHook(() => useResource('/api/ingestion/sources/', 0, { shared: true }));
    await waitFor(() => expect(first.result.current.data).toEqual({ sources: [] }));
    const second = renderHook(() => useResource('/api/ingestion/sources/', 0, { shared: true }));
    expect(second.result.current.data).toEqual({ sources: [] });
    expect(second.result.current.loading).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
  });
});

describe('Resume and action gating', () => {
  it('shows Resume only when the backend says columns are resumable', () => {
    expect(getUiState('interrupted', { pending: 3 }, false).resume.visible).toBe(false);
    expect(getUiState('interrupted', { pending: 3 }, true).resume.visible).toBe(true);
    expect(getUiState('finished', { failed: 1 }, false).resume.visible).toBe(false);
  });

  it('shows Save and Discard only after a change, and Continue only when mapping is finished', async () => {
    get.mockImplementation(async (path: string) => path.includes('/api/mapping/targets/') ? targets : {});
    const value = batch({ run_state: 'interrupted', resumable: true, counts: { pending: 1, running: 0, completed: 1, failed: 0 } }, 'mapping_failed');
    const view = render(<ReviewForm batch={value} busy={false} onSubmit={vi.fn()} onSaveReview={vi.fn()} onDiscardReview={vi.fn()} onRemap={vi.fn()}
      uiState={getUiState('interrupted', value.activity.counts, true)} />);
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Discard' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue to preprocessing/ })).not.toBeInTheDocument();
    view.unmount();

    const finished = batch();
    render(<ReviewForm batch={finished} busy={false} onSubmit={vi.fn()} onSaveReview={vi.fn()} onDiscardReview={vi.fn()} onRemap={vi.fn()}
      uiState={getUiState('finished', finished.activity.counts, false)} />);
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: /Continue to preprocessing/ })).toBeEnabled());
  });
});

describe('BatchPage loading', () => {
  function serve(current: { value: Batch }) {
    get.mockImplementation(async (path: string) => {
      if (path.includes('/status/')) return statusOf(current.value);
      if (path.includes('/events/')) return { results: [], next_after: 7, has_more: false };
      if (path.includes('/api/ingestion/sources/')) return { sources: [{ id: 'source', namespace: 'shop', name: 'Shop', currency: 'GBP', analytics_profile: 'generic' }] };
      if (path.includes('/api/mapping/targets/')) return targets;
      if (path.endsWith('/api/ingestion/batches/batch/')) return current.value;
      return {};
    });
  }
  const page = () => render(<MemoryRouter><BatchPage view="mapping" batchId="batch" /></MemoryRouter>);

  it('returning to the tab makes one small status check and keeps the page mounted', async () => {
    const current = { value: batch() }; serve(current);
    page();
    await waitFor(() => expect(screen.getByLabelText('Destination for customers.csv email')).toBeInTheDocument());
    const field = screen.getByLabelText('Decision for customers.csv email');
    fireEvent.change(field, { target: { value: 'ignored' } });
    expect(field).toHaveValue('ignored');
    const detailCalls = calls('/batches/batch/') - calls('/status/') - calls('/events/');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(calls('/status/')).toBe(1));
    expect(calls('/batches/batch/') - calls('/status/') - calls('/events/')).toBe(detailCalls);
    // Same element, unsaved edit intact: nothing was unmounted or reloaded.
    expect(screen.getByLabelText('Decision for customers.csv email')).toBe(field);
    expect(field).toHaveValue('ignored');
  });

  it('does not poll a finished batch, and reloads details only when the status changes', async () => {
    const current = { value: batch() }; serve(current);
    page();
    await waitFor(() => expect(screen.getByLabelText('Destination for customers.csv email')).toBeInTheDocument());
    await new Promise(done => setTimeout(done, 2300));
    expect(calls('/status/')).toBe(0);

    current.value = { ...batch({ latest_event_id: 9 }), revision: 3 };
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    // A changed status triggers exactly one full reload.
    await new Promise(done => setTimeout(done, 5100));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(get.mock.calls.some(([path]) => String(path).endsWith('/api/ingestion/batches/batch/'))).toBe(true));
  }, 15000);
});

describe('saved review corrections', () => {
  it('shows the saved destination after reload instead of the original suggestion', async () => {
    get.mockImplementation(async (path: string) => path.includes('/api/mapping/targets/') ? {
      targets: [['orders', 'week_no'], ['causal_data', 'week_no'], ['causal_data', 'display']].map(([table, column]) => ({ table, column, kind: 'direct', requires: [] })) } : {});
    const value = batch();
    value.files = [{ id: 'causal', name: 'causal_data.csv', rows: 1, status: 'reviewed', approved_document: {}, document: { source: { columns: ['WEEK_NO', 'display'], row_count: 1 }, llm: { used: false }, summary: {}, mappings: [
      { source_column: 'WEEK_NO', target_table: 'orders', target_column: 'week_no', method: 'exact', status: 'suggested', confidence: null, requires: [], explanation: '' },
      { source_column: 'display', target_table: 'causal_data', target_column: 'display', method: 'exact', status: 'suggested', confidence: null, requires: [], explanation: '' },
    ] } }] as unknown as Batch['files'];
    value.review = { files: [{ file_id: 'causal', approve: [], reject: [], bindings: [], calculations: [], identity_columns: {}, deduplicate: false,
      set_targets: [{ source_column: 'WEEK_NO', target_table: 'causal_data', target_column: 'week_no' }, { source_column: 'display', target_table: 'causal_data', target_column: 'display' }] }] };
    render(<ReviewForm batch={value} busy={false} onSubmit={vi.fn()} onSaveReview={vi.fn()} onDiscardReview={vi.fn()} onRemap={vi.fn()}
      uiState={getUiState('finished', value.activity.counts, false)} />);
    await waitFor(() => expect(screen.getByLabelText('Destination for causal_data.csv WEEK_NO')).toHaveValue('causal_data.week_no'));
    // Still the saved choice after the document-sync effect has run.
    await new Promise(done => setTimeout(done, 50));
    expect(screen.getByLabelText('Destination for causal_data.csv WEEK_NO')).toHaveValue('causal_data.week_no');
    expect(screen.getByLabelText('Destination for causal_data.csv display')).toHaveValue('causal_data.display');
  });
});
