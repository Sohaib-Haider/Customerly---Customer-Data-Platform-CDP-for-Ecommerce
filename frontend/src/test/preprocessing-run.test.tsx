import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { PreprocessingRun } from '../components/PreprocessingRun';

const base: any = { id: 'b', source_id: 's', status: 'reviewed', revision: 2, review: {}, report: {}, segmentation: {}, created_at: '2026-12-01',
  files: [{ id: 'f', name: 'orders.csv', rows: 3, status: 'reviewed', document: {} }], activity: { stage: null, operation_id: null, started_at: null } };
const view = (batch: any, events: any[] = []) => render(<MemoryRouter><PreprocessingRun batch={batch} events={events} busy={false} onRun={() => {}} onSave={() => {}} editHref="/x" /></MemoryRouter>);

afterEach(() => vi.restoreAllMocks());

it('shows the full-screen loader with a live log while the job runs', () => {
  view({ ...base, activity: { ...base.activity, job: { id: 'j', kind: 'validate', stage: 'preprocessing', status: 'running' } } },
    [{ id: 1, stage: 'preprocessing', code: 'x', level: 'info', message: 'Checked the selected columns for issues.', occurred_at: '', metadata: {} }]);
  expect(screen.getByRole('status', { name: 'Preprocessing in progress' })).toBeInTheDocument();
  expect(screen.getByText('Checked the selected columns for issues.')).toBeInTheDocument();
});

it('shows the short reason on the failure screen', () => {
  view({ ...base, activity: { ...base.activity, job: { id: 'j', kind: 'validate', stage: 'preprocessing', status: 'failed', error: 'Stopped after 3 attempts.' } } });
  expect(screen.getByRole('alert', { name: 'Preprocessing failed' })).toHaveTextContent('Stopped after 3 attempts.');
});

it('shows results with metrics, pills and steps', () => {
  view({ ...base, status: 'validated', report: { summary: { rows_in: 3, rows_out: 2, duplicates_removed: 1, trimmed_cells: 2, blank_cells: 0, completeness_before: 0.9, completeness_after: 1, seconds: 1.2 },
    scan: { totals: { rows: 3, missing_cells: 0 }, relationship_issues: [] }, files: { f: { rows_before: 3, rows_after: 2, removed_duplicate_rows: 1, trimmed_cells: 2 } } } });
  expect(screen.getByLabelText('Preprocessing results')).toBeInTheDocument();
  expect(screen.getByText('FIXED')).toBeInTheDocument();
  expect(screen.getAllByText('100%').length).toBeGreaterThan(0); expect(screen.queryByText('90% → 100%')).not.toBeInTheDocument();
  expect(screen.queryByText('1.2s')).not.toBeInTheDocument(); // Time taken card removed
});

it('skips the confetti screen in reduced-motion mode', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), addEventListener() {}, removeEventListener() {} }));
  const running = { ...base, activity: { ...base.activity, job: { id: 'j', kind: 'validate', stage: 'preprocessing', status: 'running' } } };
  const { rerender } = view(running);
  rerender(<MemoryRouter><PreprocessingRun batch={{ ...base, status: 'validated', report: { summary: {}, files: {} } }} events={[]} busy={false} onRun={() => {}} onSave={() => {}} editHref="/x" /></MemoryRouter>);
  expect(screen.queryByLabelText('Preprocessing complete')).not.toBeInTheDocument();
  expect(screen.getByLabelText('Preprocessing results')).toBeInTheDocument();
  vi.unstubAllGlobals();
});
