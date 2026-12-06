import { useEffect, useMemo, useRef, useState } from 'react';

import { CheckCheck, ChevronDown, FileSpreadsheet, Plus, RefreshCw, RotateCcw, ShieldCheck, Trash2 } from 'lucide-react';

import { useResource } from '../hooks';

import { ErrorNotice, Notice, Status } from '../components/ui';

import type { Batch, Mapping, Row, Source } from '../types';
import { getUiState, MAPPING_TOOLTIPS, type MappingUiState } from '../mappingState';

const BUSY_REASON = 'Wait for the current action to finish';
const NO_CHANGES_REASON = 'No unsaved changes';



const RELATIONSHIPS = ['orders.customer_id', 'order_items.order_id', 'order_items.product_id', 'events.customer_id', 'events.product_id', 'message_sends.customer_id', 'message_sends.campaign_id', 'coupon_redemptions.customer_id', 'coupon_redemptions.campaign_id', 'causal_data.product_id'];

const OCCURRENCES = ['order_items', 'events', 'coupon_redemptions', 'causal_data'];

type FieldDecision = { source: string; target: string; decision: string; edited?: boolean; autoIgnored?: boolean; decisionEdited?: boolean };

type FileDecision = { file_id: string; fields: FieldDecision[]; bindings: { source_column: string; target: string }[]; calculations: { operation: string; source_columns: string[]; format: string }[]; identity_columns: Record<string, string[]>; deduplicate: boolean };

type SegmentSettings = { enabled: boolean; observation_date: string; update_memberships: boolean; membership_threshold: string };



export function buildReview(files: FileDecision[], settings: Record<string, SegmentSettings>) {

  return { files: files.map(file => ({ file_id: file.file_id,

    set_targets: file.fields.filter(field => field.decision === 'approved' && field.target).map(field => { const [table, column] = field.target.split('.'); return { source_column: field.source, target_table: table, target_column: column }; }),

    reject: file.fields.filter(field => field.decision === 'ignored').map(field => field.source),

    bindings: file.bindings.map(binding => { const [table, column] = binding.target.split('.'); return { source_column: binding.source_column, target_table: table, target_column: column }; }),

    calculations: file.calculations.map(calc => ({ operation: calc.operation, source_columns: calc.source_columns,

      target_table: calc.operation === 'date' ? 'orders' : calc.operation === 'multiply' ? 'order_items' : 'message_sends',

      target_column: calc.operation === 'date' ? 'order_date' : calc.operation === 'multiply' ? 'sales_value' : 'channel_norm',

      ...(calc.operation === 'date' && calc.format ? { format: calc.format } : {}) })),

    identity_columns: Object.fromEntries(Object.entries(file.identity_columns).filter(([, keys]) => keys.length)), deduplicate: file.deduplicate,

  })), segment_options: Object.fromEntries(Object.entries(settings).map(([key, option]) => [key, {

    enabled: option.enabled, update_memberships: option.enabled && option.update_memberships,

    ...(key === 'clv' && option.enabled && option.observation_date ? { observation_date: option.observation_date } : {}),

    ...(option.enabled && option.update_memberships && option.membership_threshold !== '' ? { membership_threshold: option.membership_threshold } : {}),

  }])) };

}



export function aiMappingState(mapping?: Mapping) {
  const note = mapping?.review_note || '';
  const outcome = mapping?.ai_outcome || (note.startsWith('unsupported_schema:') ? 'no_schema_match'
    : note.startsWith('llm_error:') || note.startsWith('llm_unavailable:') ? 'request_failed'
    : mapping?.method === 'llm' ? mapping.target_table && mapping.target_column && mapping.status !== 'unmapped' ? 'mapped' : 'needs_review' : 'not_run');
  if (outcome === 'mapped') return { tone: 'success', text: 'AI Mapping', detail: 'Mapped successfully.' };
  if (outcome === 'request_failed') return { tone: 'failed', text: 'AI request failed',
    detail: `${mapping?.ai_error_code ? `HTTP ${mapping.ai_error_code} · ` : ''}${mapping?.ai_attempts ? `${mapping.ai_attempts} attempt(s). ` : ''}Retry available.` };
  if (outcome === 'no_schema_match') return { tone: 'unsupported', text: 'No schema match', detail: 'AI found no matching database field. Skipped by default.' };
  if (outcome === 'needs_review') return { tone: 'review', text: 'Needs review', detail: 'AI responded but could not establish a reliable match.' };
  return null;
}

export function mappingAppearance(mapping: Mapping | undefined, field: { target: string; edited?: boolean }) {

  if (field.edited && field.target) return { tone: 'manual', text: 'Manually mapped' };

  if (field.target && mapping?.status !== 'unmapped') return { tone: mapping?.method === 'llm' ? 'ai' : 'rules', text: mapping?.method === 'llm' ? 'AI detected' : 'Exact / alias detected' };

  if (mapping?.review_note?.startsWith('unsupported_schema:')) return { tone: 'unsupported', text: 'No current schema target — AI assessment' };

  return { tone: 'unresolved', text: 'AI unresolved / unavailable — review needed' };

}



export function ReviewForm({ batch, source, busy, onSubmit, onSaveReview, onDiscardReview, onRemap, onRetryColumn, onReset, onDirty, initialFileId, uiState }: { batch: Batch; source?: Source; busy: boolean; onSubmit: (review: Row) => void; onSaveReview?: (review: Row) => Promise<void>; onDiscardReview?: () => void; onRemap: (files: Row[], failedOnly?: boolean) => Promise<Batch>; onRetryColumn?: (fileId: string, column: string) => Promise<Row>; onReset?: () => void; onDirty?: () => void; initialFileId?: string; uiState?: MappingUiState }) {

  // The target catalog is fixed for the running backend; share it instead of refetching per form.
  const targets = useResource<{ targets: { table: string; column: string; kind: string; requires: string[] }[] }>('/api/mapping/targets/', 0, { shared: true });
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!actionsOpen) return;
    const outside = (event: MouseEvent) => { if (!actionsRef.current?.contains(event.target as Node)) setActionsOpen(false); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setActionsOpen(false); };
    document.addEventListener('mousedown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', escape); };
  }, [actionsOpen]);

  const [files, setFiles] = useState<FileDecision[]>(() => batch.files.map(file => {

    const saved = batch.review?.files?.find((item: Row) => item.file_id === file.id);

    const corrected = new Map<string, Row>((saved?.set_targets || []).map((item: Row) => [item.source_column, item]));

    const document = file.document;

    return { file_id: file.id, fields: (document.mappings || []).map(mapping => {

      const correction = corrected.get(mapping.source_column);

      const target = correction ? `${correction.target_table}.${correction.target_column}` : mapping.target_table && mapping.target_column ? `${mapping.target_table}.${mapping.target_column}` : '';

      const approved = correction || saved?.approve?.includes(mapping.source_column) || (saved?.approve_suggested && mapping.status === 'suggested') || (saved?.approve_exact && mapping.method === 'exact');

      const autoIgnored = !target && !mapping.review_note?.startsWith('pending:') && !saved?.reject?.includes(mapping.source_column);
      return { source: mapping.source_column, target, autoIgnored, decisionEdited: !!approved || !!saved?.reject?.includes(mapping.source_column), decision: saved?.reject?.includes(mapping.source_column) ? 'ignored' : target && mapping.status !== 'unmapped' ? 'approved' : 'ignored' };

    }), bindings: (saved?.bindings || []).map((item: Row) => ({ source_column: item.source_column, target: `${item.target_table}.${item.target_column}` })),

      calculations: (saved?.calculations || []).map((item: Row) => ({ operation: item.operation, source_columns: item.source_columns, format: item.format || '' })),

      identity_columns: saved?.identity_columns || {}, deduplicate: saved?.deduplicate || false };

  }));

  // New file results arrive through polling while the same form stays mounted.

  useEffect(() => {

    setFiles(current => current.map(file => {

      const uploaded = batch.files.find(item => item.id === file.file_id);

      if (!uploaded?.document?.mappings) return file;

      return { ...file, fields: uploaded.document.mappings.map(mapping => {

        const old = file.fields.find(field => field.source === mapping.source_column);

        if (old?.edited) return old;

        const target = mapping.target_table && mapping.target_column ? `${mapping.target_table}.${mapping.target_column}` : '';
        const autoIgnored = !target && !mapping.review_note?.startsWith('pending:');
        return { source: mapping.source_column, target, autoIgnored,
          decision: old?.decisionEdited ? old.decision : target && mapping.status !== 'unmapped' ? 'approved' : 'ignored',
          decisionEdited: old?.decisionEdited };

      }) };

    }));

  }, [batch.files]);

  const [segments, setSegments] = useState<Record<string, SegmentSettings>>(() => Object.fromEntries(['churn', 'clv'].map(key => {

    const saved = batch.review?.segment_options?.[key];

    return [key, { enabled: saved?.enabled ?? key === 'churn', observation_date: saved?.observation_date || '', update_memberships: saved?.update_memberships ?? true, membership_threshold: saved?.membership_threshold || '' }];

  })));

  const [error, setError] = useState('');
  const [dirty, setDirty] = useState(false);

  const groups = useMemo(() => { const result: Record<string, string[]> = {}; targets.data?.targets.forEach(item => (result[item.table] ||= []).push(`${item.table}.${item.column}`)); return result; }, [targets.data]);

  const updateFile = (index: number, transform: (value: FileDecision) => FileDecision) => { onDirty?.(); setDirty(true); setFiles(old => old.map((item, i) => i === index ? transform(item) : item)); };

  const updateSegment = (key: string, values: Partial<SegmentSettings>) => { onDirty?.(); setDirty(true); setSegments(old => ({ ...old, [key]: { ...old[key], ...values } })); };

  const count = files.reduce((total, file) => total + file.fields.filter(field => field.decision === 'approved').length, 0);

  const canRetry = (field: FieldDecision) => !field.target;

  const [activeFileId, setActiveFileId] = useState(initialFileId || batch.files[0]?.id || '');
  const visibleFileId = batch.files.some(file => file.id === activeFileId) ? activeFileId : batch.files[0]?.id;
  const [retryMessage, setRetryMessage] = useState('');

  const retryingKeys = useRef(new Set<string>());

  const [retrying, setRetrying] = useState<string[]>([]);

  const [columnResults, setColumnResults] = useState<Record<string, Mapping>>({});
  function failedMapping(fileId: string, field: FieldDecision) {
    if (field.target) return false;
    const document = batch.files.find(file => file.id === fileId)?.document;
    const mapping = columnResults[`${fileId}:${field.source}`] || document?.mappings?.find(item => item.source_column === field.source);
    if (mapping?.ai_outcome && mapping.ai_outcome !== 'not_run') return mapping.ai_outcome === 'request_failed';
    const note = mapping?.review_note || '';
    return !!mapping && !note.startsWith('pending:') && !note.startsWith('unsupported_schema:') &&
      ((mapping.ai_attempts || 0) > 0 || note.startsWith('llm_error:') || note.startsWith('llm_unavailable:') || (!!document?.llm?.error && !document.llm.error.startsWith('llm_skipped:')));
  }
  const ui = uiState ?? getUiState(batch.activity?.run_state ?? (batch.activity?.can_resume && batch.activity?.stage === 'mapping' ? 'interrupted' : 'finished'), batch.activity?.counts, batch.activity?.resumable);
  // Explain every disabled action instead of leaving the button silently inert.
  const mappingReason = ui.runState === 'running' ? MAPPING_TOOLTIPS.running : ui.runState === 'interrupted' ? MAPPING_TOOLTIPS.interrupted : undefined;
  const saveBlockedReason = busy ? BUSY_REASON : mappingReason ?? (!dirty ? NO_CHANGES_REASON : undefined);
  const checkBlockedReason = busy ? BUSY_REASON : !ui.checkIssues.enabled ? ui.checkIssues.tooltip ?? mappingReason : !targets.data ? 'Loading mapping targets' : undefined;
  const failedFileCount = ui.failedCount;


  async function retryColumn(fileId: string, column: string) {

    onDirty?.();
    const key = `${fileId}:${column}`;

    if (!onRetryColumn || retryingKeys.current.has(key)) return;

    retryingKeys.current.add(key); setRetrying([...retryingKeys.current]);

    try {

      const result = await onRetryColumn(fileId, column);

      setColumnResults(old => ({ ...old, [key]: result.mapping }));

      setFiles(old => old.map(file => file.file_id !== fileId ? file : ({ ...file,

        fields: file.fields.map(field => field.source !== column || !canRetry(field) ? field :

          result.mapping.target_table && result.mapping.target_column ? { ...field,

            target: `${result.mapping.target_table}.${result.mapping.target_column}`, autoIgnored: false,
            decision: field.decisionEdited ? field.decision : 'approved' } : field) })));

      if (result.mapping.target_table && result.mapping.target_column) setDirty(true);

      if (result.error) setError(result.error);

    } catch (failure) { setError((failure as Error).message); }

    finally { retryingKeys.current.delete(key); setRetrying([...retryingKeys.current]); }

  }

  async function retryMapping(fileId?: string, column?: string, failedOnly = false) {
    onDirty?.();

    const selected = files.filter(file => !fileId || file.file_id === fileId).map(file => ({

      file_id: file.file_id, columns: file.fields.filter(field => (failedOnly ? failedMapping(file.file_id, field) : canRetry(field)) && (!column || field.source === column)).map(field => field.source),

    })).filter(file => file.columns.length);

    if (!selected.length) return;

    setError(''); setRetryMessage('Retrying AI mapping…');

    try {

      const updated = await (failedOnly ? onRemap(selected, true) : onRemap(selected));

      setFiles(current => current.map(file => {

        const selection = selected.find(item => item.file_id === file.file_id);

        const document = updated.files.find(item => item.id === file.file_id)?.document;

        if (!selection || !document) return file;

        return { ...file, fields: file.fields.map(field => {

          if (!canRetry(field) || !selection.columns.includes(field.source)) return field;

          const mapping = document.mappings.find(item => item.source_column === field.source);

          return mapping?.target_table && mapping.target_column ? { ...field, target: `${mapping.target_table}.${mapping.target_column}`, autoIgnored: false, decision: field.decisionEdited ? field.decision : 'approved' } : field;

        }) };

      }));

      const failed = updated.files.some(file => selected.some(item => item.file_id === file.id) && file.document.llm?.error);
      setDirty(true);

      setRetryMessage(failed ? 'AI mapping could not finish for some fields. Check the file messages below; your decisions were kept.' : 'AI mapping updated. Review and approve the new suggestions.');

    } catch (failure) { setError((failure as Error).message); setRetryMessage(''); }

  }

  async function saveReview() {
    if (!onSaveReview || !dirty) return;
    setError('');
    try { await onSaveReview(buildReview(files, segments)); setDirty(false); }
    catch (failure) { setError((failure as Error).message); }
  }

  function submit(event: React.FormEvent) {

    event.preventDefault(); setError('');

    if (!files.some(file => file.fields.some(field => field.decision === 'approved' && field.target) || file.bindings.length || file.calculations.length)) return setError('Choose at least one column to import. Files with only skipped columns will be left out.');

    for (const [key, options] of Object.entries(segments)) {

      if (!options.enabled) continue;

      if (key === 'clv' && !source?.currency) return setError('CLV requires a declared source currency.');

      if (options.update_memberships && options.membership_threshold !== '' && ( !Number.isFinite(Number(options.membership_threshold)) || Number(options.membership_threshold) < 0 || (key === 'churn' && Number(options.membership_threshold) > 1))) return setError('Enter a valid optional audience threshold.');

    }

    onSubmit(buildReview(files, segments));

  }

  return <form onSubmit={submit} className="review-form"><fieldset className="review-fieldset"><Notice>Only columns set to Import and selected relationship/calculation inputs continue. Skipped columns are not saved. Identifiers and original amounts are protected. Preprocessing cannot be skipped.</Notice><ErrorNotice error={targets.error} retry={targets.refresh} /><div className="section-heading"><div><h2>Review field mapping</h2><p>Mapped columns default to Import; unmapped columns default to Skip. Your choices are kept. Each retry allows up to 3 attempts per column.</p></div><div className="mapping-actions-menu" ref={actionsRef}><button type="button" className={`button mapping-more-button${ui.moreActionsPulse ? ' has-failures' : ''}${actionsOpen ? ' is-open' : ''}`} aria-haspopup="menu" aria-expanded={actionsOpen} onClick={() => setActionsOpen(open => !open)}>More actions <ChevronDown size={15} />{failedFileCount > 0 && <span className="mapping-failure-count">{failedFileCount}</span>}</button>{actionsOpen && <div className="mapping-actions-dropdown" role="menu"><button type="button" role="menuitem" title={ui.retryAll.tooltip} disabled={!ui.retryAll.enabled || busy} onClick={() => { setActionsOpen(false); void retryMapping(undefined, undefined, true); }}><span>Retry all failed files</span><small>{ui.runState === 'running' ? 'Wait for mapping to finish' : ui.runState === 'interrupted' ? 'Resume mapping first' : ui.failedCount ? `${ui.failedCount} failed columns` : 'No failed files right now'}</small></button><button type="button" role="menuitem" className="reset-action" disabled={!onReset} onClick={() => { setActionsOpen(false); onReset?.(); }}><span>Reset all mapping</span><small>Clears your changes and re-runs AI on every file</small></button></div>}</div></div>{retryMessage && <Notice>{retryMessage}</Notice>}<ErrorNotice error={error} /><div className="csv-tabs" role="tablist" aria-label="CSV files">{batch.files.map(file => <button type="button" role="tab" aria-selected={file.id === visibleFileId} id={`file-tab-${file.id}`} aria-controls={`file-panel-${file.id}`} key={file.id} onClick={() => setActiveFileId(file.id)}>{file.name}</button>)}</div>{files.map((file, index) => ({ file, index })).filter(item => item.file.file_id === visibleFileId).sort((a, b) => {

    const rank = (id: string) => { const status = batch.files.find(item => item.id === id)?.status; return status === 'mapped' ? 0 : status === 'mapping' ? 1 : status === 'mapping_failed' ? 2 : 3; };

    return rank(a.file.file_id) - rank(b.file.file_id) || a.index - b.index;

  }).map(({ file, index }) => {

    const uploaded = batch.files.find(item => item.id === file.file_id)!; const columns = uploaded.document.source?.columns || [];

    if (!uploaded.document.mappings?.length) return <section className="panel review-file" role="tabpanel" id={`file-panel-${file.file_id}`} aria-labelledby={`file-tab-${file.file_id}`} key={file.file_id}><div className="section-heading"><h2>{uploaded.name}</h2><Status value={uploaded.status === 'uploaded' ? 'pending' : uploaded.status} /></div><p>{uploaded.status === 'mapping' ? 'Mapping this file now… Results will appear here when it finishes.' : uploaded.status === 'mapping_failed' ? 'Mapping paused after bounded attempts. Resume mapping retries unfinished columns only.' : 'Waiting for its turn. Completed files appear while the others continue.'}</p></section>;

    return <section className="panel review-file" role="tabpanel" id={`file-panel-${file.file_id}`} aria-labelledby={`file-tab-${file.file_id}`} key={file.file_id}><div className="section-heading"><div className="file-title"><span className="file-icon"><FileSpreadsheet size={21} /></span><div><h2>{uploaded.name}</h2><Status value={uploaded.status === 'mapped' && uploaded.document.llm?.error ? 'needs_review' : uploaded.status} /><p>{uploaded.rows.toLocaleString()} rows · {columns.length} columns detected</p>{uploaded.document.mapping_progress && <p>{uploaded.document.mapping_progress.completed_columns.length} columns completed · {uploaded.document.mapping_progress.pending_columns.length} unfinished</p>}</div></div><div className="button-row"><button type="button" className="button small-button" title={ui.retryAll.tooltip} disabled={busy || !ui.retryAll.enabled || !file.fields.some(field => failedMapping(file.file_id, field))} onClick={() => void retryMapping(file.file_id, undefined, true)}><RefreshCw size={15} />Retry failed mappings — this file</button><button type="button" className="button small-button" title={ui.runState === 'running' ? 'Wait for mapping to finish' : ui.runState === 'interrupted' ? 'Resume mapping first' : undefined} disabled={busy || ui.runState !== 'finished' || !file.fields.some(field => canRetry(field) && !field.target)} onClick={() => void retryMapping(file.file_id)}><RefreshCw size={15} />Retry AI mapping for this file</button><button type="button" className="button small-button" disabled={busy} onClick={() => updateFile(index, current => ({ ...current, fields: current.fields.map(field => field.target ? { ...field, decision: 'approved', decisionEdited: true } : field) }))}><CheckCheck size={15} />Import mapped fields</button></div></div>{uploaded.document.llm?.error && <p className="mapping-note">AI mapping issue: {uploaded.document.llm.error}. Existing suggestions are kept; you can retry or map fields manually.</p>}<div className="table-scroll"><table className="mapping-table"><colgroup><col style={{ width: '18%' }} /><col style={{ width: '3%' }} /><col style={{ width: '27%' }} /><col style={{ width: '20%' }} /><col style={{ width: '14%' }} /><col style={{ width: '18%' }} /></colgroup><thead><tr><th>CSV column</th><th aria-label="Maps to"></th><th>Database column</th><th>Status</th><th>Your decision</th><th>AI mapping</th></tr></thead><tbody>{file.fields.map((field, j) => {

      const mapping: Mapping | undefined = columnResults[`${file.file_id}:${field.source}`] || uploaded.document.mappings.find(item => item.source_column === field.source);

      const appearance = mappingAppearance(mapping, field);

      const aiState = aiMappingState(mapping);
      const confidence = mapping?.confidence != null && Number.isFinite(mapping.confidence) ? Math.round(Math.min(1, Math.max(0, mapping.confidence)) * 100) : null;
      const fileCompleted = ['mapped', 'reviewed', 'validated', 'validation_failed', 'saved'].includes(uploaded.status);
      const retryUi = ui.columnRetry(fileCompleted, mapping?.retry_count ?? 0, mapping?.confidence);
      return <tr key={field.source} className="mapping-row"><td><b>{field.source}</b></td><td className="mapping-direction" aria-hidden="true">→</td><td><select aria-label={`Destination for ${uploaded.name} ${field.source}`} value={field.target} disabled={busy} onChange={event => updateFile(index, current => ({ ...current, fields: current.fields.map((item, k) => k === j ? { ...item, target: event.target.value, decision: event.target.value ? 'approved' : 'ignored', autoIgnored: false, edited: true } : item) }))}><option value="">Choose a destination</option>{Object.entries(groups).map(([table, values]) => <optgroup key={table} label={table}>{values.map(value => <option value={value} key={value}>{value}</option>)}</optgroup>)}</select></td><td>{aiState ? <div title={mapping?.ai_message || mapping?.explanation}><span className={`mapping-outcome ${aiState.tone}`}>{aiState.text}</span><small className="block muted mapping-outcome-detail">{aiState.detail}</small></div> : <span className={mapping?.method === 'exact' || mapping?.method === 'alias' ? `mapping-outcome ${mapping.method}` : undefined} title={mapping?.explanation}>{mapping?.method === 'exact' ? 'Exact' : mapping?.method === 'alias' ? 'Alias' : mapping?.method === 'none' ? 'Not mapped' : mapping?.method || 'Manual'}</span>}{confidence !== null && <div className="mapping-confidence"><small>Confidence {confidence}%</small><div className="mapping-confidence-track" role="progressbar" aria-label={`Mapping confidence for ${uploaded.name} ${field.source}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={confidence}><span className={confidence >= 90 ? 'high' : confidence >= 70 ? 'medium' : 'low'} style={{ width: `${confidence}%` }} /></div></div>}</td><td><select aria-label={`Decision for ${uploaded.name} ${field.source}`} value={field.decision} disabled={busy} onChange={event => updateFile(index, current => ({ ...current, fields: current.fields.map((item, k) => k === j ? { ...item, decision: event.target.value, autoIgnored: false, decisionEdited: true } : item) }))}><option value="approved" disabled={!field.target}>Import</option><option value="ignored">Skip</option></select></td><td>{retryUi.visible ? <button type="button" className="button small-button" aria-label={`Retry AI mapping for ${uploaded.name} ${field.source}`} title={retryUi.tooltip} disabled={!onRetryColumn || busy || retrying.includes(`${file.file_id}:${field.source}`) || !retryUi.enabled || (!canRetry(field) && !failedMapping(file.file_id, field))} onClick={() => void retryColumn(file.file_id, field.source)}><RefreshCw size={14} />{retrying.includes(`${file.file_id}:${field.source}`) ? 'Retrying this field…' : 'Retry AI mapping'}</button> : null}</td></tr>;

    })}</tbody></table></div><fieldset disabled={busy}><details className="advanced-review"><summary><span>File relationships & advanced settings</span><ChevronDown size={16} /></summary><p className="small muted">Tell us which source keys connect your records. Matching IDs resolve within this store and source; files are never joined by row position.</p><div className="section-heading"><h3>Relationships</h3><button type="button" className="text-button" disabled={busy} onClick={() => updateFile(index, current => ({ ...current, bindings: [...current.bindings, { source_column: columns[0], target: RELATIONSHIPS[0] }] }))}><Plus size={14} />Add relationship</button></div>{file.bindings.map((binding, j) => <div className="editor-row" key={j}><label className="field">Source key<select value={binding.source_column} onChange={event => updateFile(index, current => ({ ...current, bindings: current.bindings.map((item, k) => k === j ? { ...item, source_column: event.target.value } : item) }))}>{columns.map(col => <option key={col}>{col}</option>)}</select></label><span className="editor-arrow">→</span><label className="field">Related field<select value={binding.target} onChange={event => updateFile(index, current => ({ ...current, bindings: current.bindings.map((item, k) => k === j ? { ...item, target: event.target.value } : item) }))}>{RELATIONSHIPS.map(value => <option key={value}>{value}</option>)}</select></label><button className="icon-button" type="button" aria-label="Remove relationship" onClick={() => updateFile(index, current => ({ ...current, bindings: current.bindings.filter((_, k) => k !== j) }))}><Trash2 size={16} /></button></div>)}<div className="section-heading"><h3>Explicit calculations</h3><button type="button" className="text-button" onClick={() => updateFile(index, current => ({ ...current, calculations: [...current.calculations, { operation: 'date', source_columns: [columns[0]], format: '' }] }))}><Plus size={14} />Add calculation</button></div>{file.calculations.map((calculation, j) => <div className="calculation-row" key={j}><label className="field">Operation<select value={calculation.operation} onChange={event => updateFile(index, current => ({ ...current, calculations: current.calculations.map((item, k) => k === j ? { ...item, operation: event.target.value, source_columns: event.target.value === 'multiply' ? [columns[0], columns[1] || columns[0]] : [columns[0]] } : item) }))}><option value="date">Extract order date → orders.order_date</option><option value="multiply">Multiply → order_items.sales_value</option><option value="channel_norm">Normalize channel → message_sends.channel_norm</option></select></label><div className="editor-row">{calculation.source_columns.map((col, position) => <label className="field" key={position}>Input {position + 1}<select value={col} onChange={event => updateFile(index, current => ({ ...current, calculations: current.calculations.map((item, k) => k === j ? { ...item, source_columns: item.source_columns.map((value, p) => p === position ? event.target.value : value) } : item) }))}>{columns.map(value => <option key={value}>{value}</option>)}</select></label>)}{calculation.operation === 'date' && <label className="field">Date format (optional)<input value={calculation.format} placeholder="e.g. %d/%m/%Y; blank for ISO" onChange={event => updateFile(index, current => ({ ...current, calculations: current.calculations.map((item, k) => k === j ? { ...item, format: event.target.value } : item) }))} /></label>}<button className="icon-button" type="button" aria-label="Remove calculation" onClick={() => updateFile(index, current => ({ ...current, calculations: current.calculations.filter((_, k) => k !== j) }))}><Trash2 size={16} /></button></div></div>)}<h3>Stable row identifiers</h3><p className="small muted">For exports with line/event IDs, select keys so already imported records are recognized and skipped. Without keys, changed or reordered files become new occurrences.</p><div className="identity-grid">{OCCURRENCES.map(table => <label className="field" key={table}>{table}<select multiple value={file.identity_columns[table] || []} aria-label={`${uploaded.name} ${table} identity columns`} onChange={event => updateFile(index, current => ({ ...current, identity_columns: { ...current.identity_columns, [table]: Array.from(event.target.selectedOptions, option => option.value) } }))}>{columns.map(value => <option key={value}>{value}</option>)}</select></label>)}</div><label className="checkbox-line"><input type="checkbox" checked={file.deduplicate} onChange={event => updateFile(index, current => ({ ...current, deduplicate: event.target.checked }))} />Remove exact duplicate selected rows in this file</label><p className="small muted">Off by default: repeated purchases and events can be genuine. Hold Ctrl/Cmd to select or deselect multiple identity fields.</p></details></fieldset></section>;

  })}<section className="panel"><div className="section-heading"><div><h2>Prepare your audiences</h2><p>Run predictions after saving. Churn uses the model’s classification. CLV selects the top 20% by predicted spending.</p></div><ShieldCheck size={21} className="muted" /></div><fieldset disabled={busy}><div className="segment-settings">{['churn', 'clv'].map(key => { const option = segments[key]; const eligible = key !== 'clv' || !!source?.currency; return <div key={key}><label className="checkbox-line"><input type="checkbox" checked={option.enabled} disabled={!eligible} onChange={event => updateSegment(key, { enabled: event.target.checked })} /><b>{key === 'churn' ? 'Churn risk' : 'Future high-value / CLV'}</b></label><p className="small muted">{key === 'churn' ? 'Uses available customer attributes. Missing evidence can make a prediction unavailable.' : eligible ? 'Predicts the next 90 days of purchase revenue in your source currency; model inputs are converted to GBP.' : 'Declare a source currency to enable CLV.'}</p>{option.enabled && <><p className="small muted">{key === 'churn' ? 'Automatically includes customers predicted to churn.' : 'Automatically uses the day after the latest purchase and selects the top 20% of eligible customers.'}</p><details><summary>Advanced settings (optional)</summary>{key === 'clv' && <label className="field">Use a different history cutoff date<input type="date" value={option.observation_date} onChange={event => updateSegment(key, { observation_date: event.target.value })} /></label>}<label className="checkbox-line"><input type="checkbox" checked={option.update_memberships} onChange={event => updateSegment(key, { update_memberships: event.target.checked })} />Update audience membership</label>{option.update_memberships && <label className="field">{key === 'churn' ? 'Probability threshold (0–1)' : `Minimum predicted revenue (${source?.currency || 'source currency'})`}<input type="number" min="0" max={key === 'churn' ? '1' : undefined} step="0.00000001" value={option.membership_threshold} onChange={event => updateSegment(key, { membership_threshold: event.target.value })} placeholder="Leave blank for automatic selection" /><small>Leave blank for the automatic rule. Enter a value only to override it.</small></label>}</details></>}</div>; })}</div></fieldset></section><div className="review-footer"><div><b>{count} columns selected for import</b><p>Save your mapping choices, then check data issues before preprocessing.</p></div><div className="button-row review-actions">{onSaveReview && <button type="button" className="button" title={saveBlockedReason} disabled={!!saveBlockedReason} onClick={() => void saveReview()}>Save changes</button>}{onDiscardReview && <button type="button" className="button" title={busy ? BUSY_REASON : !dirty ? NO_CHANGES_REASON : undefined} disabled={!dirty || busy} onClick={onDiscardReview}>Discard changes</button>}<button className="button primary" title={checkBlockedReason} disabled={!!checkBlockedReason}><ShieldCheck size={17} />Check data issues</button></div></div><ErrorNotice error={error} /></fieldset></form>;

}


