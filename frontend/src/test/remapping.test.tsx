import { fireEvent, render, screen, waitFor, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ReviewForm, mappingAppearance, aiMappingState } from '../pages/Review';
import type { Batch } from '../types';

vi.mock('../hooks', () => ({ useResource: () => ({ data: { targets: ['source_customer_id', 'email', 'phone_number'].map(column => ({ table: 'customers', column, kind: 'direct', requires: [] })) }, refresh: vi.fn(), error: null }) }));
afterEach(cleanup);

it('distinguishes AI failure from an explicit unsupported schema assessment', () => {
  expect(mappingAppearance(undefined, { target: '' }).tone).toBe('unresolved');
  expect(mappingAppearance({ review_note: 'llm_unavailable: missing key' } as any, { target: '' }).tone).toBe('unresolved');
  expect(mappingAppearance({ review_note: 'unsupported_schema: no target' } as any, { target: '' }).tone).toBe('unsupported');
  expect(mappingAppearance({ method: 'llm', status: 'suggested' } as any, { target: 'customers.email' }).tone).toBe('ai');
});

it.each(['field', 'file'])('retries %s scope while preserving edited and ignored fields', async scope => {
  const batch = { id: 'batch', revision: 1, review: {}, files: [{ id: 'file', name: 'customers.csv', rows: 1, status: 'mapped',
    document: { source: { columns: ['customer', 'email', 'Mystery'] }, llm: {}, mappings: [
      { source_column: 'customer', target_table: 'customers', target_column: 'source_customer_id', method: 'alias', status: 'suggested' },
      { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' },
      { source_column: 'Mystery', target_table: null, target_column: null, method: 'none', status: 'needs_review' },
    ] } }] } as unknown as Batch;
  const updated = structuredClone(batch);
  Object.assign(updated.files[0].document.mappings[2], { target_table: 'customers', target_column: 'phone_number', method: 'llm' });
  const retry = vi.fn().mockResolvedValue(updated);
  const retryColumn = vi.fn().mockResolvedValue({ mapping: updated.files[0].document.mappings[2], error: null });
  render(<ReviewForm batch={batch} busy={false} onSubmit={vi.fn()} onRemap={retry} onRetryColumn={retryColumn} />);
  fireEvent.change(screen.getByLabelText('Destination for customers.csv customer'), { target: { value: 'customers.email' } });
  fireEvent.change(screen.getByLabelText('Decision for customers.csv email'), { target: { value: 'ignored' } });
  const name = scope === 'field' ? 'Retry customers.csv Mystery' : scope === 'file' ? 'Retry unmatched columns' : 'Retry all files';
  if (scope === 'file') { fireEvent.click(screen.getByRole('button', { name: 'File actions' })); fireEvent.click(screen.getByRole('menuitem', { name })); }
  else fireEvent.click(screen.getByRole('button', { name }));
  await waitFor(() => expect(screen.getByLabelText('Destination for customers.csv Mystery')).toHaveValue('customers.phone_number'));
  if (scope === 'field') {
    expect(retryColumn).toHaveBeenCalledWith('file', 'Mystery');
    expect(retry).not.toHaveBeenCalled();
  } else expect(retry).toHaveBeenCalledWith([{ file_id: 'file', columns: ['Mystery'] }]);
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
  Object.assign(updated.files[1], { status: 'mapped', document: { source: { columns: ['email'] }, llm: {}, mappings: [
    { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' },
  ] } });
  view.rerender(renderForm(updated));
  // All files are stacked by default: the finished file and the one still mapping.
  await waitFor(() => expect(screen.getByLabelText('Destination for second.csv email')).toHaveValue('customers.email'));
  expect(screen.getByText('Mapping this file now… Results will appear here when it finishes.')).toBeVisible();
  // Choosing one file shows only that file.
  view.rerender(<ReviewForm batch={updated} busy={true} onSubmit={vi.fn()} onRemap={vi.fn()} selectedFileId="second" />);
  expect(screen.queryByText('Mapping this file now… Results will appear here when it finishes.')).toBeNull();
  expect(screen.getByLabelText('Destination for second.csv email')).toBeInTheDocument();
});


it('blocks mapping actions and row retries while mapping is running', () => {
  const batch = { id: 'batch', revision: 1, review: {}, files: [{ id: 'file', name: 'one.csv', rows: 1, status: 'mapping',
    document: { source: { columns: ['A', 'B'] }, llm: {}, mappings: ['A', 'B'].map(source_column => ({
      source_column, method: 'none', status: 'needs_review', target_table: null, target_column: null,
    })) } }],
    activity: { run_state: 'running', counts: { pending: 0, running: 1, completed: 0, failed: 0 } },
  } as unknown as Batch;
  const retryColumn = vi.fn();
  const retryBatch = vi.fn();
  render(<ReviewForm batch={batch} busy={false} onSubmit={vi.fn()} onRemap={retryBatch} onRetryColumn={retryColumn} />);
  const a = screen.getByRole('button', { name: 'Retry one.csv A' });
  expect(a).toBeDisabled();
  expect(a).toHaveAttribute('title', 'Wait for mapping to finish');
  fireEvent.click(screen.getByRole('button', { name: /More actions/ }));
  expect(screen.getByRole('menuitem', { name: /^Retry failed/ })).toBeDisabled();
  expect(screen.queryByRole('button', { name: /Continue to preprocessing/ })).not.toBeInTheDocument();
  expect(retryColumn).not.toHaveBeenCalled(); expect(retryBatch).not.toHaveBeenCalled();
});


it('allows column retry only for completed files while interrupted', () => {
  const batch = { id: 'batch', revision: 1, review: {}, files: [{ id: 'file', name: 'one.csv', rows: 1, status: 'mapped',
    document: { source: { columns: ['A'] }, llm: {}, mappings: [
      { source_column: 'A', method: 'none', status: 'needs_review', target_table: null, target_column: null },
    ] } }],
    activity: { run_state: 'interrupted', counts: { pending: 1, running: 0, completed: 0, failed: 0 } },
  } as unknown as Batch;
  const retryColumn = vi.fn().mockResolvedValue({ mapping: { source_column: 'A', method: 'none', status: 'needs_review', target_table: null, target_column: null }, error: null });
  render(<ReviewForm batch={batch} busy={false} onSubmit={vi.fn()} onRemap={vi.fn()} onRetryColumn={retryColumn} />);
  fireEvent.click(screen.getByRole('button', { name: 'Retry one.csv A' }));
  expect(retryColumn).toHaveBeenCalledWith('file', 'A');
  fireEvent.click(screen.getByRole('button', { name: /More actions/ }));
  expect(screen.getByRole('menuitem', { name: /^Retry failed/ })).toBeDisabled();
  expect(screen.queryByRole('button', { name: /Continue to preprocessing/ })).not.toBeInTheDocument();
});


it('has no audience settings in Mapping', () => {
  const batch = { id: 'batch', revision: 1, review: {}, files: [] } as unknown as Batch;
  render(<ReviewForm batch={batch} source={{ currency: 'PKR' } as any} busy={false} onSubmit={vi.fn()} onRemap={vi.fn()} />);
  expect(screen.queryByRole('checkbox', { name: 'Future high-value / CLV' })).not.toBeInTheDocument();
  expect(screen.queryByText('Prepare your audiences')).not.toBeInTheDocument();
});


it('defaults mapped columns to Import and unmapped columns to Skip with only two choices', async () => {
  const batch = { id: 'batch', revision: 1, review: {}, files: [{ id: 'file', name: 'one.csv', rows: 1, status: 'mapped',
    document: { source: { columns: ['email', 'unknown'] }, llm: {}, mappings: [
      { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' },
      { source_column: 'unknown', target_table: null, target_column: null, method: 'none', status: 'needs_review' },
    ] } }] } as unknown as Batch;
  const submit = vi.fn();
  render(<ReviewForm batch={batch} busy={false} onSubmit={submit} onRemap={vi.fn()} />);
  const imported = screen.getByLabelText('Decision for one.csv email');
  const skipped = screen.getByLabelText('Decision for one.csv unknown');
  expect(imported).toHaveValue('approved'); expect(skipped).toHaveValue('ignored');
  expect(Array.from(imported.querySelectorAll('option')).map(item => item.textContent)).toEqual(['Import', 'Skip']);
  fireEvent.click(screen.getByRole('button', { name: /Continue to preprocessing/ }));
  expect(submit).toHaveBeenCalled();
  expect(submit.mock.calls[0][0].files[0].reject).toEqual(['unknown']);
});


it.each(['all files', 'this file'])('retries only failed columns for %s', async scope => {
  const batch = { id: 'batch', revision: 1, review: {}, files: [{ id: 'file', name: 'one.csv', rows: 1, status: 'mapped',
    document: { source: { columns: ['email', 'failed', 'unsupported', 'waiting'] }, llm: {}, mappings: [
      { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'llm', status: 'suggested', ai_attempts: 1 },
      { source_column: 'failed', target_table: null, target_column: null, method: 'none', status: 'needs_review', ai_attempts: 3 },
      { source_column: 'unsupported', target_table: null, target_column: null, method: 'none', status: 'needs_review', ai_attempts: 1, review_note: 'unsupported_schema: no field' },
      { source_column: 'waiting', target_table: null, target_column: null, method: 'none', status: 'needs_review', ai_attempts: 0, review_note: 'pending: not attempted' },
    ] } }],
    activity: { run_state: 'finished', counts: { pending: 0, running: 0, completed: 3, failed: 1 } },
  } as unknown as Batch;
  const remap = vi.fn().mockResolvedValue(batch);
  render(<ReviewForm batch={batch} busy={false} onSubmit={vi.fn()} onRemap={remap} />);
  if (scope === 'all files') {
    fireEvent.click(screen.getByRole('button', { name: /More actions/ }));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Retry failed/ }));
  } else {
    fireEvent.click(screen.getByRole('button', { name: 'File actions' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Retry failed columns' }));
  }
  await waitFor(() => expect(remap).toHaveBeenCalledWith([{ file_id: 'file', columns: ['failed'] }], true));
});


it('distinguishes AI mapping outcomes without calling uncertainty a missing schema field', () => {
  expect(aiMappingState({ ai_outcome: 'mapped' } as any)?.tone).toBe('success');
  const error = aiMappingState({ ai_outcome: 'request_failed', ai_attempts: 3, ai_error_code: 503 } as any);
  expect(error?.tone).toBe('failed'); expect(error?.detail).toContain('HTTP 503');
  expect(aiMappingState({ ai_outcome: 'no_schema_match' } as any)?.text).toBe('No schema match');
  expect(aiMappingState({ ai_outcome: 'needs_review' } as any)?.text).toBe('Needs review');
});
