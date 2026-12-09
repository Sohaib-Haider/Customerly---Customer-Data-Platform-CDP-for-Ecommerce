import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Batch } from '../types';

const get = vi.fn();
const api = { get, post: vi.fn(), request: vi.fn(), upload: vi.fn(), download: vi.fn() };
vi.mock('../connection', () => ({ useConnection: () => ({ api, connected: true, expired: false, modal: false, open: vi.fn(), close: vi.fn() }) }));

import { invalidateShared } from '../hooks';
import { getUiState } from '../mappingState';
import { ReviewForm } from '../pages/Review';

afterEach(() => { cleanup(); get.mockReset(); invalidateShared(); });

const link = { source_column: 'Customer ID', target_table: 'orders', target_column: 'customer_id', parent_table: 'customers', required: true };
const ordersBatch = (links = [link]): Batch => ({
  id: 'batch', source_id: 'source', status: 'reviewed', revision: 2, review: {}, report: {}, created_at: '2026-12-07T00:00:00Z', updated_at: '2026-12-07T00:00:00Z',
  segmentation: { pending: 0, completed: 0, failed: 0, superseded: 0 },
  activity: { run_state: 'finished', counts: { pending: 0, running: 0, completed: 2, failed: 0 }, resumable: false, operation_id: null, stage: null,
    started_at: null, can_resume: false, stalled: false, llm_active: false, active_ai_columns: [], latest_event_id: 1 },
  files: [{ id: 'orders', name: 'orders.csv', rows: 2, status: 'reviewed', approved_document: {}, suggested_links: { links, ambiguous: [] },
    document: { source: { columns: ['Source Order ID', 'Customer ID'], row_count: 2 }, llm: { used: false }, summary: {}, mappings: [
      { source_column: 'Source Order ID', target_table: 'orders', target_column: 'source_order_id', method: 'exact', status: 'suggested', confidence: null, requires: [], explanation: '' },
      { source_column: 'Customer ID', target_table: 'customers', target_column: 'source_customer_id', method: 'exact', status: 'suggested', confidence: null, requires: [], explanation: '' },
    ] } }],
} as unknown as Batch);

const renderForm = (value: Batch, onSubmit = vi.fn()) => {
  get.mockResolvedValue({ targets: [['orders', 'source_order_id'], ['customers', 'source_customer_id'], ['orders', 'customer_id']].map(([table, column]) => ({ table, column, kind: 'direct', requires: [] })) });
  render(<ReviewForm batch={value} busy={false} onSubmit={onSubmit} onSaveReview={vi.fn()} onDiscardReview={vi.fn()} onRemap={vi.fn()}
    uiState={getUiState('finished', value.activity.counts, false)} />);
  return onSubmit;
};

const withMappingLinks = (needs_you: string[] = []) => {
  const value = ordersBatch([]);
  (value.files[0].document as any).links = { links: [{ source_column: 'Customer ID', target_table: 'orders', target_column: 'customer_id' }], channel: null, needs_you };
  return value;
};

it('uses the links worked out during mapping without asking', async () => {
  const submit = renderForm(withMappingLinks());
  await screen.findByLabelText('Destination for orders.csv Customer ID');
  expect(screen.queryByRole('status', { name: 'Missing links in orders.csv' })).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: /Continue to preprocessing/ })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: /Continue to preprocessing/ }));
  await waitFor(() => expect(submit).toHaveBeenCalled());
  expect(submit.mock.calls[0][0].files[0].bindings).toEqual([{ source_column: 'Customer ID', target_table: 'orders', target_column: 'customer_id' }]);
});

it('keeps the saved review instead of the mapping links', async () => {
  const value = withMappingLinks();
  value.review = { files: [{ file_id: 'orders', approve: [], reject: [], calculations: [], identity_columns: {}, deduplicate: false, set_targets: [], bindings: [] }] };
  const submit = renderForm(value);
  await waitFor(() => expect(screen.getByRole('button', { name: /Continue to preprocessing/ })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: /Continue to preprocessing/ }));
  await waitFor(() => expect(submit).toHaveBeenCalled());
  expect(submit.mock.calls[0][0].files[0].bindings).toEqual([]);
});

it('lists what needs a decision from mapping', async () => {
  renderForm(withMappingLinks(['orders.csv fills orders but has no ID column for it (orders.source_order_id).']));
  expect(await screen.findByRole('region', { name: 'File connections' })).toHaveTextContent('has no ID column');
});

const twoFiles = () => {
  const value = ordersBatch();
  value.files.push({ ...structuredClone(value.files[0]), id: 'orders2', name: 'orders2.csv' } as any);
  return value;
};

it('lists missing links from every file in one panel and adds them all at once', async () => {
  get.mockResolvedValue({ targets: [] });
  const save = vi.fn(async () => undefined);
  render(<ReviewForm batch={twoFiles()} busy={false} onSubmit={vi.fn()} onSaveReview={save} onDiscardReview={vi.fn()} onRemap={vi.fn()}
    uiState={getUiState('finished', { pending: 0, running: 0, completed: 2, failed: 0 }, false)} />);
  const panel = await screen.findByRole('region', { name: 'File connections' });
  expect(within(panel).getByText('orders.csv')).toBeInTheDocument();
  expect(within(panel).getByText('orders2.csv')).toBeInTheDocument();
  fireEvent.click(within(panel).getByRole('button', { name: /Add all 2 links/ }));
  expect(within(panel).getByText(/Every file is connected/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(save).toHaveBeenCalled());
  const review = (save.mock.calls[0] as any)[0];
  expect(review.files.map((file: any) => file.bindings.length)).toEqual([1, 1]);
});

it('shows only the chosen file in the links panel and the sections', async () => {
  get.mockResolvedValue({ targets: [] });
  render(<ReviewForm batch={twoFiles()} busy={false} onSubmit={vi.fn()} onRemap={vi.fn()} selectedFileId="orders2"
    uiState={getUiState('finished', { pending: 0, running: 0, completed: 2, failed: 0 }, false)} />);
  const panel = await screen.findByRole('region', { name: 'File connections' });
  expect(within(panel).queryByText('orders.csv')).toBeNull();
  expect(within(panel).getByRole('button', { name: /Add all 1 link$/ })).toBeInTheDocument();
  expect(screen.queryByLabelText('Destination for orders.csv Customer ID')).toBeNull();
  expect(screen.getByLabelText('Destination for orders2.csv Customer ID')).toBeInTheDocument();
});

it('marks files that need attention, styled only while closed', async () => {
  get.mockResolvedValue({ targets: [] });
  render(<ReviewForm batch={ordersBatch()} busy={false} onSubmit={vi.fn()} onRemap={vi.fn()}
    uiState={getUiState('finished', { pending: 0, running: 0, completed: 1, failed: 0 }, false)} />);
  const section = await screen.findByLabelText('orders.csv', { selector: 'details' });
  expect(section).toHaveClass('needs-attention');
  expect(within(section).getByText(/Needs attention · 1 missing link/)).toBeInTheDocument();
});
