import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { PreparationProgress } from '../pages/Audiences';

const job = (values: object) => ({ id: 'j', segment_key: 'churn', status: 'running', total: 400, processed: 200, predicted: 180, unavailable: 20,
  reused: 0, member_count: 35, error_code: '', updated_at: '2026-12-08T10:00:00Z', ...values }) as any;

it('shows live progress and counts while preparing', () => {
  const { rerender } = render(<PreparationProgress job={job({})} />);
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '50');
  expect(screen.getByText(/200 \/ 400 customers/)).toHaveTextContent('35 members');
  rerender(<PreparationProgress job={job({ processed: 400, status: 'completed' })} />);
  expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100');
});

it('says when it waits for the worker and when results are stale', () => {
  render(<PreparationProgress job={job({ status: 'queued', processed: 0, waiting_for_worker: true, stale: true })} />);
  expect(screen.getByText('Waiting for the worker to start')).toBeInTheDocument();
  expect(screen.getByText(/New data was saved after this preparation started/)).toBeInTheDocument();
});
