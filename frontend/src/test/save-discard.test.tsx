import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { BatchPage } from '../pages/Uploads';

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), upload: vi.fn() } }));
vi.mock('../connection', () => ({ useConnection: () => ({ api, connected: true }) }));
vi.mock('../hooks', () => ({ useResource: () => ({ data: { targets: [{ table: 'customers', column: 'email', kind: 'direct', requires: [] }], sources: [] }, error: null, refresh: vi.fn() }) }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const batch = { id: 'batch', status: 'mapped', revision: 2, review: {}, report: {}, segmentation: {}, created_at: '2026-12-08',
  activity: { stage: null, run_state: 'finished', counts: { pending: 0, running: 0, completed: 1, failed: 0 } },
  files: [{ id: 'file', name: 'one.csv', rows: 1, status: 'mapped', document: { source: { columns: ['email'] }, llm: {}, mappings: [
    { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' }] } }] };

const open = async () => {
  api.get.mockImplementation((path: string) => Promise.resolve(path.includes('events/') ? { results: [] } : batch));
  render(<MemoryRouter initialEntries={['/uploads/batch']}><Routes><Route path="/uploads/:id" element={<BatchPage />} /></Routes></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('Decision for one.csv email'), { target: { value: 'ignored' } });
  expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Discard' })).toBeInTheDocument();
};

it('hides Save and Discard once changes are saved', async () => {
  await open();
  api.post.mockResolvedValue({ ...batch, revision: 3, status: 'reviewed', review: { files: [{ file_id: 'file', reject: ['email'], set_targets: [] }] } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
  expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
});

it('hides Save and Discard once changes are discarded', async () => {
  await open();
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
  expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
  expect(screen.getByLabelText('Decision for one.csv email')).toHaveValue('approved');
});
