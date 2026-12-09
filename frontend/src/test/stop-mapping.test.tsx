import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MappingToggle } from '../pages/Uploads';
import type { Batch } from '../types';

const batch = (activity: Partial<Batch['activity']>) => ({ activity: { operation_id: null, stage: null, started_at: null, ...activity } }) as unknown as Batch;

describe('Stop / Resume mapping toggle', () => {
  it('shows Stop mapping while a mapping job runs', () => {
    const onToggle = vi.fn();
    render(<MappingToggle batch={batch({ run_state: 'running', job: { id: '1', kind: 'map', stage: 'mapping', status: 'running' } })} busy={false} onToggle={onToggle} />);
    fireEvent.click(screen.getByRole('button', { name: /stop mapping/i }));
    expect(onToggle).toHaveBeenCalledWith(true);
  });

  it('switches to Resume mapping once stopped', () => {
    const onToggle = vi.fn();
    render(<MappingToggle batch={batch({ run_state: 'interrupted', stopped: true, job: { id: '1', kind: 'map', stage: 'mapping', status: 'stopped' } })} busy={false} onToggle={onToggle} />);
    fireEvent.click(screen.getByRole('button', { name: /resume mapping/i }));
    expect(onToggle).toHaveBeenCalledWith(false);
  });

  it('is hidden when mapping is finished', () => {
    const { container } = render(<MappingToggle batch={batch({ run_state: 'finished' })} busy={false} onToggle={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });
});
