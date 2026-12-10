import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Check, CircleAlert, LoaderCircle, Minus, X } from 'lucide-react';
import type { Activity, Batch, Row } from '../types';
import { label, number } from '../format';

type Phase = 'idle' | 'running' | 'saving' | 'done' | 'results' | 'failed';
type StepState = 'pass' | 'fail' | 'skip';

const reducedMotion = () => typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const percent = (value?: number) => `${Math.round((value ?? 0) * 1000) / 10}%`;

export function preprocessingRunning(batch: Batch) {
  const job = batch.activity?.job;
  const jobRunning = !!job && job.kind === 'validate' && ['queued', 'running'].includes(job.status);
  return jobRunning || (batch.activity?.stage === 'preprocessing' && !batch.activity?.stalled);
}

export function savingRunning(batch: Batch) {
  const job = batch.activity?.job;
  return (!!job && job.kind === 'process' && ['queued', 'running'].includes(job.status)) || batch.activity?.stage === 'saving';
}

export function failureReason(batch: Batch): string {
  const job = batch.activity?.job;
  if (job?.kind === 'validate' && job.status === 'failed' && job.error) return job.error;
  const errors = batch.report?.errors;
  if (!errors) return 'Preprocessing stopped. No business data was saved.';
  if (typeof errors === 'string') return errors;
  const first = Array.isArray(errors) ? errors[0] : errors.detail ?? errors.message ?? Object.values(errors)[0];
  return typeof first === 'string' ? first : Array.isArray(first) ? String(first[0]) : JSON.stringify(first);
}

function fileStatus(result: Row): [string, string] {
  if (result.skipped) return ['SKIPPED', 'skip'];
  if (result.possible_duplicates_kept) return ['KEPT · REVIEW', 'review'];
  if (result.removed_duplicate_rows || result.trimmed_cells) return ['FIXED', 'fixed'];
  if (result.blank_cells) return ['KEPT · REVIEW', 'review'];
  return ['CLEAN', 'clean'];
}

export function preprocessingSteps(batch: Batch): { title: string; state: StepState; detail: string }[] {
  const summary = batch.report?.summary || {};
  const scan = batch.report?.scan;
  const failed = batch.status === 'validation_failed';
  const blockers = (scan?.relationship_issues || []).filter((item: Row) => item.severity === 'blocker').length;
  return [
    { title: 'Scan selected columns', state: scan ? 'pass' : failed ? 'fail' : 'skip',
      detail: scan ? `${number(scan.totals?.rows ?? 0)} rows checked · ${number(scan.totals?.missing_cells ?? 0)} blank cells found` : 'Scan did not run.' },
    { title: 'Trim extra spaces', state: failed ? 'skip' : summary.trimmed_cells ? 'pass' : 'skip',
      detail: summary.trimmed_cells ? `${number(summary.trimmed_cells)} cells trimmed` : 'No extra spaces found.' },
    { title: 'Remove duplicate rows', state: failed ? 'skip' : summary.duplicates_removed ? 'pass' : 'skip',
      detail: summary.duplicates_removed ? `${number(summary.duplicates_removed)} rows removed${summary.possible_duplicates_kept ? ` · ${number(summary.possible_duplicates_kept)} possible duplicates kept` : ''}`
        : summary.possible_duplicates_kept ? `${number(summary.possible_duplicates_kept)} possible duplicates kept (no ID columns)` : 'No duplicates found.' },
    { title: 'Leave blank cells empty', state: failed ? 'skip' : summary.blank_cells ? 'pass' : 'skip',
      detail: summary.blank_cells ? `${number(summary.blank_cells)} blank cells left empty, never guessed` : 'No blank cells.' },
    { title: 'Check values and links', state: failed ? 'fail' : batch.status === 'validated' ? 'pass' : 'skip',
      detail: failed ? (blockers ? `${blockers} missing link(s) or required field(s)` : failureReason(batch)) : 'IDs, amounts, dates and links are valid.' },
  ];
}

function Confetti() {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const element = canvas.current; const context = element?.getContext?.('2d');
    if (!element || !context) return;
    const width = element.width = element.offsetWidth || 600; const height = element.height = element.offsetHeight || 400;
    const colors = ['#2563eb', '#60a5fa', '#22c55e', '#f59e0b', '#ec4899'];
    const pieces = Array.from({ length: 120 }, () => ({ x: width / 2, y: height / 3, vx: (Math.random() - 0.5) * 12, vy: -Math.random() * 10 - 3,
      size: 4 + Math.random() * 5, color: colors[Math.floor(Math.random() * colors.length)], spin: Math.random() * 6 }));
    let frame = 0; let id = 0;
    const draw = () => {
      context.clearRect(0, 0, width, height);
      for (const piece of pieces) {
        piece.vy += 0.3; piece.x += piece.vx; piece.y += piece.vy;
        context.save(); context.translate(piece.x, piece.y); context.rotate(piece.spin * frame / 20);
        context.fillStyle = piece.color; context.fillRect(-piece.size / 2, -piece.size / 2, piece.size, piece.size * 0.6); context.restore();
      }
      if (++frame < 120) id = requestAnimationFrame(draw);
    };
    id = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(id);
  }, []);
  return <canvas ref={canvas} className="prep-confetti" aria-hidden="true" />;
}

// After a failure, Edit mapping opens the file that stopped preprocessing.
export function failedFileHref(batch: Batch, editHref: string) {
  const errors = (batch.report as Row | undefined)?.errors;
  const fileId = errors && typeof errors === 'object' && !Array.isArray(errors) ? errors.file_id : Array.isArray(errors) ? errors[0]?.file_id : undefined;
  return fileId ? `${editHref}${editHref.includes('?') ? '&' : '?'}file=${encodeURIComponent(fileId)}` : editHref;
}

const SAVED_STATUSES = ['saved', 'completed', 'segments_pending', 'segments_failed'];

// Log lines of one stage, limited to the current operation when the server reports it.
function stageLog(events: Activity[], stage: string, operationId?: string | null) {
  return events.filter(event => event.stage === stage && (!operationId || event.operation_id === operationId)).slice(-8).map(event => event.message);
}

export function PreprocessingRun({ batch, events, busy, action = null, onRun, onSave, editHref, savedPanel }: {
  batch: Batch; events: Activity[]; busy: boolean; action?: 'preprocess' | 'save' | null; onRun: () => void; onSave: () => void; editHref: string; savedPanel?: ReactNode;
}) {
  // Saving has its own screen: it must never replay the preprocessing loader or its celebration.
  const saving = action === 'save' || savingRunning(batch);
  const running = !saving && (action === 'preprocess' || preprocessingRunning(batch));
  const failed = !running && !saving && (batch.status === 'validation_failed' || (batch.activity?.job?.kind === 'validate' && batch.activity.job.status === 'failed'));
  const validated = !running && !saving && (batch.status === 'validated' || SAVED_STATUSES.includes(batch.status));
  const [phase, setPhase] = useState<Phase>(saving ? 'saving' : running ? 'running' : failed ? 'failed' : validated ? 'results' : 'idle');
  const wasRunning = useRef(running);
  useEffect(() => {
    if (saving) { setPhase('saving'); wasRunning.current = false; return; }
    if (running) setPhase('running');
    else if (failed) setPhase('failed');
    else if (validated) {
      if (wasRunning.current && !reducedMotion()) {
        setPhase('done');
        const timer = setTimeout(() => setPhase('results'), 2200);
        wasRunning.current = running; return () => clearTimeout(timer);
      }
      setPhase('results');
    } else setPhase('idle');
    wasRunning.current = running;
  }, [saving, running, failed, validated]);

  if (phase === 'saving') {
    const lines = stageLog(events, 'saving', batch.activity?.operation_id);
    const log = lines.length ? lines : ['Starting to save your data…'];
    const job = batch.activity?.job;
    return <section className="prep-stage prep-loader" role="status" aria-label="Saving in progress">
      <div className="prep-ring" aria-hidden="true" />
      <h2>Saving your data to the database</h2>
      <p className="muted">{job?.waiting_for_worker ? 'Waiting for the worker to start.' : 'Saving is one all-or-nothing step: either every record is saved or none is. You can leave this page; it keeps going.'}</p>
      <ol className="prep-log">{log.map((line, index) => <li key={`${index}-${line}`} className={index === log.length - 1 ? 'active' : 'done'}>
        {index === log.length - 1 ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}<span>{line}</span></li>)}</ol>
    </section>;
  }
  if (phase === 'running') {
    const lines = stageLog(events, 'preprocessing', batch.activity?.operation_id);
    const log = lines.length ? lines : ['Starting preprocessing…'];
    const job = batch.activity?.job;
    return <section className="prep-stage prep-loader" role="status" aria-label="Preprocessing in progress">
      <div className="prep-ring" aria-hidden="true" />
      <h2>Preprocessing your data</h2>
      <p className="muted">{job?.waiting_for_worker ? 'Waiting for the worker to start.' : 'This runs on the server. You can leave this page; it keeps going.'}</p>
      <ol className="prep-log">{log.map((line, index) => <li key={`${index}-${line}`} className={index === log.length - 1 ? 'active' : 'done'}>
        {index === log.length - 1 ? <LoaderCircle size={16} className="spin" /> : <Check size={16} />}<span>{line}</span></li>)}</ol>
    </section>;
  }
  if (phase === 'done') {
    return <section className="prep-stage prep-done" role="status" aria-label="Preprocessing complete">
      <Confetti />
      <span className="prep-done-icon"><Check size={34} /></span>
      <h2>Preprocessing complete</h2>
      <p className="muted">Preparing your results…</p>
    </section>;
  }
  if (phase === 'failed') {
    return <section className="prep-stage prep-failed" role="alert" aria-label="Preprocessing failed">
      <span className="prep-failed-icon"><X size={30} /></span>
      <h2>Preprocessing needs attention</h2>
      <p className="prep-reason">{failureReason(batch)}</p>
      <p className="muted">No business data was saved.</p>
      <StepList batch={batch} />
      <div className="button-row"><Link className="button" to={failedFileHref(batch, editHref)}>Edit mapping</Link><button className="button primary" disabled={busy} onClick={onRun}>Run preprocessing again</button></div>
    </section>;
  }
  if (phase === 'results') return <PreprocessingResults batch={batch} busy={busy} onSave={onSave} editHref={editHref} savedPanel={savedPanel} />;
  return <section className="panel"><h2>Ready to preprocess</h2><p>Your mapping is saved. Preprocessing checks the selected columns, trims extra spaces, removes duplicates and validates values. Nothing is saved to the database yet.</p>
    <div className="button-row"><Link className="button" to={editHref}>Edit mapping</Link><button className="button primary" disabled={busy} onClick={onRun}>Run preprocessing</button></div></section>;
}

function StepList({ batch }: { batch: Batch }) {
  return <ul className="prep-steps">{preprocessingSteps(batch).map(step => <li key={step.title} className={step.state}>
    <span className="prep-step-icon" aria-label={step.state === 'pass' ? 'Done' : step.state === 'fail' ? 'Failed' : 'Not needed'}>{step.state === 'pass' ? <Check size={14} /> : step.state === 'fail' ? <X size={14} /> : <Minus size={14} />}</span>
    <div><b>{step.title}</b><small>{step.detail}</small></div></li>)}</ul>;
}

function PrepCharts({ batch }: { batch: Batch }) {
  const summary = batch.report?.summary || {};
  const rowsIn = Number(summary.rows_in ?? 0); const kept = Number(summary.rows_out ?? 0); const dupes = Number(summary.duplicates_removed ?? 0);
  const parts = [{ name: 'Rows kept', value: kept, color: '#2389f5' }, { name: 'Duplicates removed', value: dupes, color: '#f5a524' }, { name: 'Other rows dropped', value: Math.max(0, rowsIn - kept - dupes), color: '#ef4444' }];
  const total = parts.reduce((sum, part) => sum + part.value, 0); const length = 2 * Math.PI * 42; let start = 0;
  const counts = Object.entries((batch.report?.counts || {}) as Record<string, number>).filter(([, value]) => Number(value) > 0);
  const bars = counts.length ? counts.map(([name, value]) => ({ name: label(name), value: Number(value) }))
    : batch.files.map(file => ({ name: file.name, value: Number(batch.report?.files?.[file.id]?.rows_after ?? 0) })).filter(bar => bar.value > 0);
  const max = Math.max(1, ...bars.map(bar => bar.value));
  return <aside className="panel prep-charts" aria-label="Preprocessing overview">
    <div className="prep-charts-head"><h2>Rows overview</h2><b>{number(rowsIn)}</b></div>
    <div className="prep-donut"><svg viewBox="0 0 100 100" role="img" aria-label={`${number(kept)} of ${number(rowsIn)} rows kept`}><circle cx="50" cy="50" r="42" fill="none" stroke="#eef2f7" strokeWidth="12" />{total > 0 && parts.map(part => { const dash = (part.value / total) * length; const el = <circle key={part.name} cx="50" cy="50" r="42" fill="none" stroke={part.color} strokeWidth="12" strokeDasharray={`${dash} ${length - dash}`} strokeDashoffset={-start} transform="rotate(-90 50 50)" className="anim-arc" />; start += dash; return el; })}</svg><div className="prep-donut-center"><strong>{percent(summary.completeness_after)}</strong><small>completed</small></div></div>
    <ul className="prep-legend">{parts.map(part => <li key={part.name}><i style={{ background: part.color }} />{part.name}<b>{number(part.value)}</b></li>)}</ul>
    {bars.length > 0 && <div className="prep-bars"><h3>{counts.length ? 'Saved per table' : 'Rows per file'}</h3>{bars.map(bar => <div className="prep-hbar" key={bar.name}><div className="prep-hbar-label"><span title={bar.name}>{bar.name}</span><small>{number(bar.value)}</small></div><div className="prep-hbar-track"><i className="anim-grow-x" style={{ width: `${(bar.value / max) * 100}%` }} /></div></div>)}</div>}
  </aside>;
}

function PreprocessingResults({ batch, busy, onSave, editHref, savedPanel }: { batch: Batch; busy: boolean; onSave: () => void; editHref: string; savedPanel?: ReactNode }) {
  const summary = batch.report?.summary || {};
  const saving = savingRunning(batch);
  const cards: [string, string][] = [
    ['Rows in', number(summary.rows_in ?? 0)], ['Rows out', number(summary.rows_out ?? 0)],
    ['Duplicates removed', number(summary.duplicates_removed ?? 0)], ['Spaces trimmed', number(summary.trimmed_cells ?? 0)],
    ['Blank cells', number(summary.blank_cells ?? 0)],
  ];
  return <div className="prep-results prep-fade-in" aria-label="Preprocessing results">
    <div className="prep-cards">{cards.map(([title, value]) => <div className="prep-card" key={title}><span>{title}</span><strong>{value}</strong></div>)}</div>
    <div className="prep-grid">
      <section className="panel">
        <h2>What was preprocessed</h2>
        <div className="table-scroll"><table><thead><tr><th>File</th><th>Rows</th><th>Duplicates</th><th>Trimmed</th><th>Blanks</th><th>Status</th></tr></thead><tbody>
          {batch.files.map(file => { const result: Row | undefined = batch.report?.files?.[file.id]; if (!result) return null; const [text, tone] = fileStatus(result);
            return <tr key={file.id}><td>{file.name}</td><td>{result.skipped ? '—' : `${number(result.rows_before)} → ${number(result.rows_after)}`}</td>
              <td>{number(result.removed_duplicate_rows ?? 0)}{result.possible_duplicates_kept ? ` (+${number(result.possible_duplicates_kept)} kept)` : ''}</td>
              <td>{number(result.trimmed_cells ?? 0)}</td><td>{number(result.blank_cells ?? 0)}</td><td><span className={`prep-pill ${tone}`}>{text}</span></td></tr>; })}
        </tbody></table></div>
      </section>
      <div className="prep-side"><PrepCharts batch={batch} /><aside className="panel prep-rail"><h2>What happened</h2><StepList batch={batch} /></aside>{savedPanel}</div>
    </div>
    {saving && <div className="prep-save-line" role="status"><LoaderCircle size={15} className="spin" />Saving to the database…</div>}
    {SAVED_STATUSES.includes(batch.status)
      ? <div className="button-row"><span className="prep-pill clean">Saved to database</span></div>
      : <div className="button-row"><Link className="button" to={editHref}>Edit mapping</Link><button className="button primary" disabled={busy || saving} onClick={onSave}>Save to database</button></div>}
  </div>;
}
