import { describe, expect, it } from 'vitest';
import { getUiState, MAPPING_TOOLTIPS } from '../mappingState';

describe('getUiState', () => {
  it('defaults to a finished run with no failures', () => {
    const ui = getUiState();
    expect(ui.runState).toBe('finished');
    expect(ui.counts).toEqual({ pending: 0, running: 0, completed: 0, failed: 0 });
    expect(ui.failedCount).toBe(0);
    expect(ui.pulse).toBeNull();
    expect(ui.moreActionsPulse).toBe(false);
    expect(ui.resume).toEqual({ visible: false, primary: false, pulse: null });
    expect(ui.retryAll).toEqual({ enabled: false, tooltip: MAPPING_TOOLTIPS.noFailed });
    expect(ui.checkIssues).toEqual({ enabled: true });
    expect(ui.reset).toEqual({ enabled: true, discardsCompleted: true });
  });

  it('blocks retries, issue checks and resume while a run is active', () => {
    const ui = getUiState('running', { pending: 2, running: 1, completed: 3, failed: 1 });
    expect(ui.resume.visible).toBe(false);
    expect(ui.retryAll).toEqual({ enabled: false, tooltip: MAPPING_TOOLTIPS.running });
    expect(ui.checkIssues).toEqual({ enabled: false, tooltip: MAPPING_TOOLTIPS.running });
    expect(ui.columnRetry(true, 0)).toMatchObject({ visible: true, enabled: false, tooltip: MAPPING_TOOLTIPS.running });
    expect(ui.pulse).toBeNull();
    expect(ui.moreActionsPulse).toBe(false);
  });

  it('marks interrupted runs with an amber resume action', () => {
    const ui = getUiState('interrupted', { pending: 4, running: 0, completed: 2, failed: 0 });
    expect(ui.resume).toEqual({ visible: true, primary: true, pulse: 'amber' });
    expect(ui.pulse).toBe('amber');
    expect(ui.moreActionsPulse).toBe(false);
    expect(ui.retryAll).toEqual({ enabled: false, tooltip: MAPPING_TOOLTIPS.interrupted });
    expect(ui.checkIssues).toEqual({ enabled: false, tooltip: MAPPING_TOOLTIPS.interrupted });
    expect(ui.columnRetry(true, 0)).toEqual({ visible: true, enabled: true });
    expect(ui.columnRetry(false, 0)).toMatchObject({ visible: true, enabled: false, tooltip: MAPPING_TOOLTIPS.interrupted });
  });

  it('enables retry-all and shows a failure pulse only for finished runs with failures', () => {
    const ui = getUiState('finished', { pending: 0, running: 0, completed: 5, failed: 2 });
    expect(ui.failedCount).toBe(2);
    expect(ui.retryAll).toEqual({ enabled: true, tooltip: undefined });
    expect(ui.pulse).toBe('failed');
    expect(ui.moreActionsPulse).toBe(true);
    expect(ui.checkIssues).toEqual({ enabled: true });
    expect(ui.resume.visible).toBe(false);
  });

  it('offers column retry at any confidence with no retry limit', () => {
    const ui = getUiState('finished', { failed: 1 });
    expect(ui.columnRetry(true, 3)).toEqual({ visible: true, enabled: true });
    expect(ui.columnRetry(true, 50)).toEqual({ visible: true, enabled: true });
    expect(ui.columnRetry(true, 0, 0.95)).toEqual({ visible: true, enabled: true });
    expect(ui.columnRetry(true, 0, 0.89)).toEqual({ visible: true, enabled: true });
  });
});
