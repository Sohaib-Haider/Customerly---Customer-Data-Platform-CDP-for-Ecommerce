import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { BatchPage, NewUpload } from '../pages/Uploads';

const { api } = vi.hoisted(() => ({ api: { get: vi.fn(), post: vi.fn() } }));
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
    activity: { stage: null }, segmentation: {}, created_at: '2026-11-28' };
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
    activity: { stage: null }, segmentation: {}, created_at: '2026-11-28' };
  api.get.mockImplementation((path: string) => Promise.resolve(path.includes('events/') ? { results: [] } : batch));
  api.post.mockImplementation(() => new Promise(() => {}));
  render(<MemoryRouter initialEntries={['/uploads/batch']}><Routes><Route path="/uploads/:id" element={<BatchPage />} /></Routes></MemoryRouter>);
  fireEvent.click(await screen.findByRole('button', { name: 'Reset & start mapping again' }));
  expect(api.post).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('dialog').querySelector('button.button.primary')!);
  await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/ingestion/batches/batch/map/', {
    revision: 3, use_llm: true, restart: true,
  }));
});

 it('shows interrupted mapping with resume and reset, without a running indicator or automatic request', async () => {
  const batch = { id: 'batch', status: 'mapped', revision: 3, files: [], review: {}, report: {},
    activity: { stage: 'mapping', can_resume: true }, segmentation: {}, created_at: '2026-11-28' };
  api.get.mockImplementation((path: string) => Promise.resolve(path.includes('events/') ? { results: [] } : batch));
  render(<MemoryRouter initialEntries={['/uploads/batch']}><Routes><Route path="/uploads/:id" element={<BatchPage />} /></Routes></MemoryRouter>);
  await screen.findByRole('heading', { name: 'Mapping interrupted' });
  expect(screen.getByRole('button', { name: 'Resume mapping' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Reset & start mapping again' })).toBeEnabled();
  expect(screen.queryByText('Mapping is in progress…')).not.toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
});
