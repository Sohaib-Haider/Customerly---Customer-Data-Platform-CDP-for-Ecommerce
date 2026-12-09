import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { BatchPage, NewUpload, UploadedFileCards } from '../pages/Uploads';

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn(), upload: vi.fn() } }));
vi.mock('../connection', () => ({ useConnection: () => ({ api, connected: true }) }));
vi.mock('../hooks', () => ({ useResource: () => ({ data: { targets: [], sources: [{ id: 'source', namespace: 'shop', name: 'Shop', currency: 'GBP', analytics_profile: 'retail' }] }, error: null, refresh: vi.fn() }) }));
afterEach(() => { cleanup(); vi.clearAllMocks(); localStorage.clear(); });

it('resumes an existing upload without posting its CSVs or starting mapping', async () => {
  localStorage.setItem('customerly.upload-intent.source', JSON.stringify({ request_key: 'saved-key', manifest: '[]' }));
  api.get.mockResolvedValue({ results: [{ id: 'existing' }] });
  render(<MemoryRouter initialEntries={['/uploads/new']}><Routes>
    <Route path="/uploads/new" element={<NewUpload />} />
    <Route path="/uploads/existing" element={<p>Saved upload resumed</p>} />
  </Routes></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'source' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Resume previous upload' }));
  await screen.findByText('Saved upload resumed');
  expect(api.get).toHaveBeenCalledWith('/api/ingestion/batches/?request_key=saved-key&limit=1');
  expect(api.post).not.toHaveBeenCalled();
});

it('does not automatically map on opening or remounting even with old navigation state', async () => {
  const batch = { id: 'batch', status: 'uploaded', revision: 0, files: [], report: {},
    activity: { stage: null, run_state: 'finished', counts: { pending: 0, running: 0, completed: 0, failed: 0 } }, segmentation: {}, created_at: '2026-11-28' };
  api.get.mockImplementation((path: string) => Promise.resolve(path.includes('events/') ? { results: [] } : batch));
  api.post.mockImplementation(() => new Promise(() => {}));
  const mount = () => render(<MemoryRouter initialEntries={[{ pathname: '/uploads/batch', state: { startMapping: true } }]}><Routes><Route path="/uploads/:id" element={<BatchPage />} /></Routes></MemoryRouter>);
  const first = mount();
  await screen.findByRole('button', { name: 'Start mapping' });
  expect(api.post).not.toHaveBeenCalled();
  first.unmount();
  mount();
  const start = await screen.findByRole('button', { name: 'Start mapping' });
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(start);
  await waitFor(() => expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/ingestion/batches/batch/map/', { revision: 0, use_llm: true }));
});

it('requires confirmation before resetting mapping', async () => {
  const batch = { id: 'batch', status: 'mapped', revision: 3, files: [], review: {}, report: {},
    activity: { stage: null, run_state: 'finished', counts: { pending: 0, running: 0, completed: 0, failed: 0 } }, segmentation: {}, created_at: '2026-11-28' };
  api.get.mockImplementation((path: string) => Promise.resolve(path.includes('events/') ? { results: [] } : batch));
  api.post.mockImplementation(() => new Promise(() => {}));
  render(<MemoryRouter initialEntries={['/uploads/batch']}><Routes><Route path="/uploads/:id" element={<BatchPage />} /></Routes></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /More actions/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: /Reset all mapping/ }));
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('dialog').querySelector('button.button.primary')!);
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/ingestion/batches/batch/map/', {
    revision: 3, use_llm: true, restart: true,
  }));
});

 it('shows interrupted mapping with reset and no resume button, without a running indicator or automatic request', async () => {
  const batch = { id: 'batch', status: 'mapped', revision: 3, files: [], review: {}, report: {},
    activity: { stage: 'mapping', can_resume: true, run_state: 'interrupted', counts: { pending: 1, running: 0, completed: 0, failed: 0 } }, segmentation: {}, created_at: '2026-11-28' };
  api.get.mockImplementation((path: string) => Promise.resolve(path.includes('events/') ? { results: [] } : batch));
  render(<MemoryRouter initialEntries={['/uploads/batch']}><Routes><Route path="/uploads/:id" element={<BatchPage />} /></Routes></MemoryRouter>);
  await screen.findByRole('heading', { name: 'Mapping interrupted' });
  expect(screen.queryByRole('button', { name: 'Resume mapping' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /More actions/ }));
  expect(screen.getByRole('menuitem', { name: /Reset all mapping/ })).toBeEnabled();
  expect(screen.queryByText('Mapping is in progress…')).not.toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});


it('saves the review, preprocesses, and only imports after Save to database', async () => {
  let current: any = { id: 'batch', status: 'mapped', source_id: 'source', revision: 1, review: {}, report: {},
    activity: { stage: null, run_state: 'finished', counts: { pending: 0, running: 0, completed: 0, failed: 0 } }, segmentation: {}, created_at: '2026-11-29', files: [{ id: 'file', name: 'customers.csv', rows: 1, status: 'mapped',
      document: { source: { columns: ['email'] }, llm: {}, mappings: [{ source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' }] } }] };
  api.get.mockImplementation((path: string) => Promise.resolve(path.includes('events/') ? { results: [] } : current));
  api.post.mockImplementation((path: string) => {
    if (path.endsWith('review/')) current = { ...current, revision: 2, status: 'reviewed' };
    if (path.endsWith('validate/')) current = { ...current, status: 'validated' };
    if (path.endsWith('process/')) current = { ...current, status: 'completed', report: { counts: {} } };
    return Promise.resolve(current);
  });
  render(<MemoryRouter initialEntries={['/uploads/batch']}><Routes><Route path="/uploads/:id" element={<BatchPage />} /></Routes></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: /Continue to preprocessing/ }));
  await waitFor(() => expect(api.post.mock.calls.map(call => call[0])).toEqual(['/api/ingestion/batches/batch/review/', '/api/ingestion/batches/batch/validate/']));
  expect(api.post).toHaveBeenCalledWith('/api/ingestion/batches/batch/validate/', { revision: 2 });
  fireEvent.click(await screen.findByRole('button', { name: 'Save to database' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/ingestion/batches/batch/process/', { revision: 2 }));
});


it('browses uploaded CSV cards with search and status filters', () => {
  const batch = { id: 'batch', source_id: 'source', created_at: '2026-11-29', files: [
    { id: 'a', name: 'customers.csv', rows: 100, status: 'mapped' },
    { id: 'b', name: 'orders.csv', rows: 200, status: 'saved' },
  ] } as any;
  const download = vi.fn();
  render(<MemoryRouter><UploadedFileCards batch={batch} onDownload={download} /></MemoryRouter>);
  expect(screen.getByRole('link', { name: 'Open mapping for customers.csv' })).toHaveAttribute('href', '/sources/source/mapping?batch=batch&file=a');
  fireEvent.change(screen.getByRole('combobox', { name: 'Filter uploaded files by status' }), { target: { value: 'saved' } });
  expect(screen.queryByText('customers.csv')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Download orders.csv' }));
  expect(download).toHaveBeenCalledWith('b', 'orders.csv');
  fireEvent.change(screen.getByRole('textbox', { name: 'Search uploaded files' }), { target: { value: 'missing' } });
  expect(screen.getByText('No matching CSV files')).toBeVisible();
});


it('shows a selected CSV uploading with real reported progress and locks its source', async () => {
  api.upload.mockImplementation((_path: string, _form: FormData, report: Function) => {
    report([{ loaded: 40, total: 100, percent: 40 }]);
    return new Promise(() => {});
  });
  render(<MemoryRouter initialEntries={['/uploads/new?source=source']}><NewUpload /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('Choose CSV files'), { target: { files: [new File(['customer\n001\n'], 'customers.csv', { type: 'text/csv' })] } });
  expect(screen.getByText(/Ready to upload/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Upload files' }));
  const progress = await screen.findByRole('progressbar', { name: 'Upload progress for customers.csv' });
  expect(progress).toHaveAttribute('aria-valuenow', '40');
  expect(screen.getByRole('button', { name: 'Remove customers.csv' })).toBeDisabled();
  expect(screen.getByLabelText('Source')).toBeDisabled();
  expect(api.upload).toHaveBeenCalledTimes(1);
});


it('starts mapping automatically only when opened from Map columns', async () => {
  const batch = { id: 'batch', source_id: 's', status: 'uploaded', revision: 0, files: [], report: {},
    activity: { stage: null, run_state: 'finished', counts: { pending: 0, running: 0, completed: 0, failed: 0 } }, segmentation: {}, created_at: '2026-11-28' };
  api.get.mockImplementation((path: string) => Promise.resolve(path.includes('events/') ? { results: [] } : batch));
  api.post.mockImplementation(() => new Promise(() => {}));
  render(<MemoryRouter initialEntries={['/sources/s/mapping?batch=batch&start=1']}><Routes><Route path="/sources/:sourceId/mapping" element={<BatchPage view="mapping" batchId="batch" />} /></Routes></MemoryRouter>);
  await waitFor(() => expect(api.post).toHaveBeenCalledExactlyOnceWith('/api/ingestion/batches/batch/map/', { revision: 0, use_llm: true }));
});

it('filters the Mapping page by the chosen file and keeps it in the URL', async () => {
  const file = (id: string, failed: boolean) => ({ id, name: `${id}.csv`, rows: 1, status: 'mapped', document: { source: { columns: ['email'] }, llm: {}, mappings: [
    failed ? { source_column: 'email', target_table: null, target_column: null, method: 'llm', status: 'needs_review', ai_outcome: 'request_failed' }
      : { source_column: 'email', target_table: 'customers', target_column: 'email', method: 'exact', status: 'suggested' }] } });
  const batch = { id: 'batch', source_id: 's', status: 'mapped', revision: 1, review: {}, report: {}, segmentation: {}, created_at: '2026-12-08',
    files: [file('first', false), file('second', true)], activity: { stage: null, run_state: 'finished', counts: { pending: 0, running: 0, completed: 2, failed: 0 } } };
  api.get.mockImplementation((path: string) => Promise.resolve(path.includes('events/') ? { results: [] } : path.includes('targets') ? { targets: [] } : batch));
  let location = '';
  const Spy = () => { location = useLocation().search; return null; };
  render(<MemoryRouter initialEntries={['/sources/s/mapping?batch=batch']}><Routes><Route path="/sources/:sourceId/mapping" element={<><BatchPage view="mapping" batchId="batch" /><Spy /></>} /></Routes></MemoryRouter>);
  const all = await screen.findByRole('button', { name: 'All (2)' });
  const failedCount = () => screen.getByText('Failed').parentElement!.querySelector('b')!.textContent;
  expect(all).toHaveAttribute('aria-pressed', 'true');
  expect(failedCount()).toBe('1');
  expect(screen.getByRole('button', { name: 'second.csv' })).toHaveClass('failed');
  expect(screen.getByRole('button', { name: 'first.csv' })).not.toHaveClass('failed');
  fireEvent.click(screen.getByRole('button', { name: 'first.csv' }));
  await waitFor(() => expect(location).toContain('file=first'));
  expect(failedCount()).toBe('0');
  expect(screen.queryByLabelText('Destination for second.csv email')).toBeNull();
});
