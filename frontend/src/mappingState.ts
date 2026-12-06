import type { MappingCounts, RunState } from './types';

export const MAPPING_TOOLTIPS = {
  running: 'Wait for mapping to finish',
  interrupted: 'Resume mapping first',
  noFailed: 'No failed files right now',
  noRetries: 'No retries left',
};

const EMPTY_COUNTS: MappingCounts = { pending: 0, running: 0, completed: 0, failed: 0 };

export type MappingUiState = {
  runState: RunState;
  counts: MappingCounts;
  failedCount: number;
  pulse: 'amber' | 'failed' | null;
  moreActionsPulse: boolean;
  resume: { visible: boolean; primary: boolean; pulse: 'amber' | null };
  retryAll: { enabled: boolean; tooltip?: string };
  checkIssues: { enabled: boolean; tooltip?: string };
  reset: { enabled: boolean; discardsCompleted: boolean };
  columnRetry: (fileCompleted: boolean, retryCount: number, confidence?: number | null) => {
    visible: boolean;
    enabled: boolean;
    tooltip?: string;
  };
};

/**
 * `resumable` comes from the backend (`activity.resumable`), the same rule the
 * Resume endpoint enforces. When it is omitted (older payloads/tests) the
 * panel falls back to an interrupted run with pending columns.
 */
export function getUiState(runState: RunState = 'finished', counts: Partial<MappingCounts> = {}, resumable?: boolean): MappingUiState {
  const normalized = { ...EMPTY_COUNTS, ...counts };
  const running = runState === 'running';
  const interrupted = runState === 'interrupted';
  const finished = runState === 'finished';
  const failedCount = normalized.failed;
  const canResume = resumable ?? (interrupted && normalized.pending > 0);
  const retryAll = running
    ? { enabled: false, tooltip: MAPPING_TOOLTIPS.running }
    : interrupted
      ? { enabled: false, tooltip: MAPPING_TOOLTIPS.interrupted }
      : { enabled: finished && failedCount > 0, tooltip: failedCount > 0 ? undefined : MAPPING_TOOLTIPS.noFailed };
  return {
    runState,
    counts: normalized,
    failedCount,
    pulse: interrupted ? 'amber' : finished && failedCount > 0 ? 'failed' : null,
    moreActionsPulse: finished && failedCount > 0,
    resume: { visible: canResume, primary: canResume, pulse: canResume ? 'amber' : null },
    retryAll,
    checkIssues: running
      ? { enabled: false, tooltip: MAPPING_TOOLTIPS.running }
      : interrupted
        ? { enabled: false, tooltip: MAPPING_TOOLTIPS.interrupted }
        : { enabled: true },
    reset: { enabled: true, discardsCompleted: true },
    columnRetry: (fileCompleted, retryCount, confidence) => {
      if (confidence != null && confidence >= 0.9) return { visible: false, enabled: false };
      if (running) return { visible: true, enabled: false, tooltip: MAPPING_TOOLTIPS.running };
      if (interrupted && !fileCompleted) return { visible: true, enabled: false, tooltip: MAPPING_TOOLTIPS.interrupted };
      if (retryCount >= 3) return { visible: true, enabled: false, tooltip: MAPPING_TOOLTIPS.noRetries };
      return { visible: true, enabled: finished || interrupted };
    },
  };
}
