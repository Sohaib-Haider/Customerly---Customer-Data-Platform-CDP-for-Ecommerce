import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReviewForm } from '../pages/Review';
import type { Batch } from '../types';

vi.mock('../hooks', () => ({ useResource: () => ({ data: { targets: ['source_customer_id', 'email', 'phone_number'].map(column => ({ table: 'customers', column, kind: 'direct', requires: [] })) }, refresh: vi.fn(), error: null }) }));
afterEach(cleanup);

it.each(['field', 'file', 'all'])('retries %s scope while preserving edited and ignored fields', async scope => {
  const batch = { id: 'batch', revision: 1, review: {}, files: [{ id: 'file', name: 'customers.csv', rows: 1, status: 'mapped',
    document: { source: { columns: ['customer', 'email', 'Mystery'] }, llm: {}, mappings: [
      { source_column: 'customer', target_table: 'customers', target_column: 'source_customer_id', method: 'alias', status: 'suggested' },
      { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' },
      { source_column: 'Mystery', target_table: null, target_column: null, method: 'none', status: 'needs_review' },
    ] } }] } as unknown as Batch;
  const updated = structuredClone(batch);
  Object.assign(updated.files[0].document.mappings[2], { target_table: 'customers', target_column: 'phone_number', method: 'llm' });
  const retry = vi.fn().mockResolvedValue(updated);
  render(<ReviewForm batch={batch} busy={false} onSubmit={vi.fn()} onRemap={retry} />);
  fireEvent.change(screen.getByLabelText('Destination for customers.csv customer'), { target: { value: 'customers.email' } });
  fireEvent.change(screen.getByLabelText('Decision for customers.csv email'), { target: { value: 'ignored' } });
  const name = scope === 'field' ? 'Retry AI mapping for customers.csv Mystery' : scope === 'file' ? 'Retry AI mapping for this file' : 'Retry AI mapping for all files';
  fireEvent.click(screen.getByRole('button', { name }));
  await waitFor(() => expect(screen.getByLabelText('Destination for customers.csv Mystery')).toHaveValue('customers.phone_number'));
  expect(retry).toHaveBeenCalledWith([{ file_id: 'file', columns: ['Mystery'] }]);
  expect(screen.getByLabelText('Destination for customers.csv customer')).toHaveValue('customers.email');
  expect(screen.getByLabelText('Decision for customers.csv customer')).toHaveValue('approved');
  expect(screen.getByLabelText('Decision for customers.csv email')).toHaveValue('ignored');
});

it('shows individual files as their mapping documents arrive through polling', async () => {
  const batch = { id: 'batch', revision: 0, review: {}, files: [
    { id: 'first', name: 'first.csv', rows: 1, status: 'mapping', document: {} },
    { id: 'second', name: 'second.csv', rows: 1, status: 'uploaded', document: {} },
  ] } as unknown as Batch;
  const renderForm = (value: Batch) => <ReviewForm batch={value} busy={true} onSubmit={vi.fn()} onRemap={vi.fn()} />;
  const view = render(renderForm(batch));
  expect(screen.getByText('Mapping this file now… Results will appear here when it finishes.')).toBeVisible();
  expect(screen.queryByLabelText('Destination for first.csv email')).toBeNull();
  const updated = structuredClone(batch);
  Object.assign(updated.files[0], { status: 'mapped', document: { source: { columns: ['email'] }, llm: {}, mappings: [
    { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' },
  ] } });
  view.rerender(renderForm(updated));
  await waitFor(() => expect(screen.getByLabelText('Destination for first.csv email')).toHaveValue('customers.email'));
  expect(screen.getByText('Waiting for its turn. Completed files appear while the others continue.')).toBeVisible();
});
