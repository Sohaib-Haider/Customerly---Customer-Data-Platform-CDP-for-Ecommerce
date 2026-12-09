import { fireEvent, render, screen, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReviewForm } from '../pages/Review';
import type { Batch } from '../types';

vi.mock('../hooks', () => ({ useResource: () => ({ data: { targets: ['source_customer_id', 'email', 'phone_number'].map(column => ({ table: 'customers', column, kind: 'direct', requires: [] })) }, refresh: vi.fn(), error: null }) }));
afterEach(cleanup);

const makeBatch = (links: object[] = []) => ({ id: 'batch', revision: 1, review: {}, files: [{ id: 'file', name: 'contacts.csv', rows: 1, status: 'mapped',
  document: { source: { columns: ['customer', 'email', 'Contact'] }, llm: {}, links: { links, needs_you: [] }, mappings: [
    { source_column: 'customer', target_table: 'customers', target_column: 'source_customer_id', method: 'alias', status: 'suggested' },
    { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' },
    { source_column: 'Contact', target_table: 'customers', target_column: 'email', method: 'llm', status: 'needs_review',
      review_note: "target_collision: customers.email is also proposed for 'email' — keep one in review" },
  ] } }] }) as unknown as Batch;

it('starts a column the mapper flagged as clashing on Skip', () => {
  render(<ReviewForm batch={makeBatch()} busy={false} onSubmit={vi.fn()} onRemap={vi.fn()} />);
  expect(screen.getByLabelText('Decision for contacts.csv email')).toHaveValue('approved');
  expect(screen.getByLabelText('Decision for contacts.csv Contact')).toHaveValue('ignored');
  expect(screen.queryByText(/Also used by/)).toBeNull();
});

it('marks a clash red and blocks Save until one column is skipped', () => {
  const onSubmit = vi.fn();
  const { container } = render(<ReviewForm batch={makeBatch()} busy={false} onSubmit={onSubmit} onRemap={vi.fn()} onSaveReview={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'File actions' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Import all matched' }));
  expect(screen.getByText("Also used by 'Contact'")).toBeInTheDocument();
  expect(screen.getByText("Also used by 'email'")).toBeInTheDocument();
  expect(container.querySelectorAll('tr.mapping-row.clash')).toHaveLength(2);
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save).toBeDisabled();
  expect(save).toHaveAttribute('title', 'Two columns in a file use the same database column. Keep one.');
  fireEvent.submit(container.querySelector('form')!);
  expect(onSubmit).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText('Decision for contacts.csv Contact'), { target: { value: 'ignored' } });
  expect(screen.queryByText(/Also used by/)).toBeNull();
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
});

it('picks up links worked out by a retry without re-adding ones already offered', () => {
  const onSubmit = vi.fn();
  const first = makeBatch([{ source_column: 'customer', target_table: 'orders', target_column: 'customer_id' }]);
  const { container, rerender } = render(<ReviewForm batch={first} busy={false} onSubmit={onSubmit} onRemap={vi.fn()} />);
  const retried = makeBatch([{ source_column: 'customer', target_table: 'orders', target_column: 'customer_id' },
    { source_column: 'customer', target_table: 'events', target_column: 'customer_id' }]);
  rerender(<ReviewForm batch={retried} busy={false} onSubmit={onSubmit} onRemap={vi.fn()} />);
  fireEvent.submit(container.querySelector('form')!);
  const bindings = onSubmit.mock.calls[0][0].files[0].bindings.map((item: { target_table: string; target_column: string }) => `${item.target_table}.${item.target_column}`);
  expect(bindings).toEqual(['orders.customer_id', 'events.customer_id']);
});

it('stops counting a failed column once you choose Skip for it', () => {
  const batch = { id: 'batch', revision: 1, review: {}, activity: { stage: null, run_state: 'finished', counts: { pending: 0, running: 0, completed: 1, failed: 1 } },
    files: [{ id: 'file', name: 'web.csv', rows: 1, status: 'mapped', document: { source: { columns: ['email', 'Activity ID'] }, llm: {}, mappings: [
      { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' },
      { source_column: 'Activity ID', target_table: null, target_column: null, method: 'none', status: 'needs_review',
        ai_outcome: 'request_failed', ai_attempts: 3, review_note: 'llm_error: 503' },
    ] } }] } as unknown as Batch;
  render(<ReviewForm batch={batch} busy={false} onSubmit={vi.fn()} onRemap={vi.fn()} />);
  expect(screen.getByLabelText('Decision for web.csv Activity ID')).toHaveValue('ignored');
  fireEvent.click(screen.getByRole('button', { name: 'File actions' }));
  expect(screen.getByRole('menuitem', { name: 'Retry failed columns' })).toBeEnabled();
  fireEvent.change(screen.getByLabelText('Decision for web.csv Activity ID'), { target: { value: 'ignored' } });
  expect(screen.getByRole('menuitem', { name: 'Retry failed columns' })).toBeDisabled();
});

it('lets you retry a column that is already mapped and uses the new result', async () => {
  const retryColumn = vi.fn().mockResolvedValue({ error: null, mapping: { source_column: 'Contact', target_table: 'customers',
    target_column: 'phone_number', method: 'llm', status: 'suggested', confidence: 0.8 } });
  render(<ReviewForm batch={makeBatch()} busy={false} onSubmit={vi.fn()} onRemap={vi.fn()} onRetryColumn={retryColumn} />);
  const button = screen.getByRole('button', { name: 'Retry contacts.csv email' });
  expect(button).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry contacts.csv Contact' }));
  await screen.findByDisplayValue('customers.phone_number');
  expect(retryColumn).toHaveBeenCalledWith('file', 'Contact');
  expect(screen.getByLabelText('Decision for contacts.csv Contact')).toHaveValue('approved');
});
