import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReviewForm, preprocessingIssues } from '../pages/Review';
import { failedFileHref } from '../components/PreprocessingRun';
import type { Batch } from '../types';

vi.mock('../hooks', () => ({ useResource: () => ({ data: { targets: [
  ...['category', 'source_product_id'].map(column => ({ table: 'products', column, kind: 'direct', requires: [] })),
  ...['category_code', 'brand'].map(column => ({ table: 'events', column, kind: 'direct', requires: [] })),
] }, refresh: vi.fn(), error: null }) }));
afterEach(cleanup);

const failedBatch = () => ({ id: 'batch', revision: 4, status: 'validation_failed',
  activity: { stage: null, run_state: 'finished', counts: { pending: 0, running: 0, completed: 3, failed: 0 } },
  report: { errors: { detail: 'Conflicting records share the same identity across the batch.', file_id: 'web', row: '2', field: 'products.category' } },
  review: { files: [{ file_id: 'web', reject: [], bindings: [], calculations: [], set_targets: [
    { source_column: 'SKU Code', target_table: 'products', target_column: 'source_product_id' },
    { source_column: 'Category Path', target_table: 'products', target_column: 'category' }] }] },
  files: [{ id: 'web', name: 'web_activity_part4.csv', rows: 2, status: 'reviewed', document: { source: { columns: ['SKU Code', 'Category Path'] }, llm: {}, mappings: [
    { source_column: 'SKU Code', target_table: 'products', target_column: 'source_product_id', method: 'llm', status: 'suggested', confidence: 0.9 },
    { source_column: 'Category Path', target_table: 'products', target_column: 'category', method: 'llm', status: 'suggested', confidence: 0.85 },
  ] } }] }) as unknown as Batch;

it('finds the CSV column behind a preprocessing error', () => {
  const issues = preprocessingIssues(failedBatch());
  expect(issues.get('web')?.get('Category Path')).toEqual({ target: 'products.category',
    message: 'Conflicting records share the same identity across the batch. (row 2)' });
  expect(issues.get('web')?.has('SKU Code')).toBe(false);
  expect(preprocessingIssues({ ...failedBatch(), status: 'reviewed' } as Batch).size).toBe(0);
});

it('marks the column red and retries only those columns from More actions', async () => {
  const retryColumn = vi.fn().mockResolvedValue({ error: null, mapping: { source_column: 'Category Path', target_table: 'events',
    target_column: 'category_code', method: 'alias', status: 'suggested' } });
  const { container } = render(<ReviewForm batch={failedBatch()} busy={false} onSubmit={vi.fn()} onRemap={vi.fn()} onRetryColumn={retryColumn} />);
  expect(screen.getByText(/Preprocessing stopped here: Conflicting records/)).toBeInTheDocument();
  expect(container.querySelectorAll('tr.prep-issue')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: /More actions/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: /Retry preprocessing issues/ }));
  await waitFor(() => expect(retryColumn).toHaveBeenCalledExactlyOnceWith('web', 'Category Path'));
  // The column now imports somewhere else, so the old error no longer applies to it.
  await waitFor(() => expect(container.querySelectorAll('tr.prep-issue')).toHaveLength(0));
});

it('opens the failing file from Edit mapping', () => {
  expect(failedFileHref(failedBatch(), '/sources/s/mapping?batch=batch')).toBe('/sources/s/mapping?batch=batch&file=web');
  expect(failedFileHref({ report: {} } as Batch, '/sources/s/mapping?batch=batch')).toBe('/sources/s/mapping?batch=batch');
});
