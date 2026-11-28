import { useEffect, useMemo, useState } from 'react';
import { CheckCheck, ChevronDown, FileSpreadsheet, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import { useResource } from '../hooks';
import { ErrorNotice, Notice, Status } from '../components/ui';
import type { Batch, Mapping, Row, Source } from '../types';

const RELATIONSHIPS = ['orders.customer_id', 'order_items.order_id', 'order_items.product_id', 'events.customer_id', 'events.product_id', 'message_sends.customer_id', 'message_sends.campaign_id', 'coupon_redemptions.customer_id', 'coupon_redemptions.campaign_id', 'causal_data.product_id'];
const OCCURRENCES = ['order_items', 'events', 'coupon_redemptions', 'causal_data'];
type FieldDecision = { source: string; target: string; decision: string; edited?: boolean };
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
    ...(key === 'clv' && option.enabled ? { observation_date: option.observation_date } : {}),
    ...(option.enabled && option.update_memberships ? { membership_threshold: option.membership_threshold } : {}),
  }])) };
}

export function ReviewForm({ batch, source, busy, onSubmit, onRemap }: { batch: Batch; source?: Source; busy: boolean; onSubmit: (review: Row) => void; onRemap: (files: Row[]) => Promise<Batch> }) {
  const targets = useResource<{ targets: { table: string; column: string; kind: string; requires: string[] }[] }>('/api/mapping/targets/');
  const [files, setFiles] = useState<FileDecision[]>(() => batch.files.map(file => {
    const saved = batch.review?.files?.find((item: Row) => item.file_id === file.id);
    const corrected = new Map<string, Row>((saved?.set_targets || []).map((item: Row) => [item.source_column, item]));
    const document = file.document;
    return { file_id: file.id, fields: (document.mappings || []).map(mapping => {
      const correction = corrected.get(mapping.source_column);
      const target = correction ? `${correction.target_table}.${correction.target_column}` : mapping.target_table && mapping.target_column ? `${mapping.target_table}.${mapping.target_column}` : '';
      const approved = correction || saved?.approve?.includes(mapping.source_column) || (saved?.approve_suggested && mapping.status === 'suggested') || (saved?.approve_exact && mapping.method === 'exact');
      return { source: mapping.source_column, target, decision: saved?.reject?.includes(mapping.source_column) ? 'ignored' : approved ? 'approved' : 'pending' };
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
        if (old && (old.edited || old.decision !== 'pending')) return old;
        return { source: mapping.source_column,
          target: mapping.target_table && mapping.target_column ? `${mapping.target_table}.${mapping.target_column}` : '',
          decision: old?.decision || 'pending' };
      }) };
    }));
  }, [batch.files]);
  const [segments, setSegments] = useState<Record<string, SegmentSettings>>(() => Object.fromEntries(['churn', 'clv'].map(key => {
    const saved = batch.review?.segment_options?.[key];
    return [key, { enabled: saved?.enabled ?? key === 'churn', observation_date: saved?.observation_date || '', update_memberships: saved?.update_memberships || false, membership_threshold: saved?.membership_threshold || '' }];
  })));
  const [error, setError] = useState('');
  const groups = useMemo(() => { const result: Record<string, string[]> = {}; targets.data?.targets.forEach(item => (result[item.table] ||= []).push(`${item.table}.${item.column}`)); return result; }, [targets.data]);
  const updateFile = (index: number, transform: (value: FileDecision) => FileDecision) => setFiles(old => old.map((item, i) => i === index ? transform(item) : item));
  const updateSegment = (key: string, values: Partial<SegmentSettings>) => setSegments(old => ({ ...old, [key]: { ...old[key], ...values } }));
  const count = files.reduce((total, file) => total + file.fields.filter(field => field.decision === 'approved').length, 0);
  const canRetry = (field: FieldDecision) => field.decision === 'pending' && !field.edited;
  const [retryMessage, setRetryMessage] = useState('');
  async function retryMapping(fileId?: string, column?: string) {
    const selected = files.filter(file => !fileId || file.file_id === fileId).map(file => ({
      file_id: file.file_id, columns: file.fields.filter(field => canRetry(field) && (!column || field.source === column)).map(field => field.source),
    })).filter(file => file.columns.length);
    if (!selected.length) return;
    setError(''); setRetryMessage('Retrying AI mapping…');
    try {
      const updated = await onRemap(selected);
      setFiles(current => current.map(file => {
        const selection = selected.find(item => item.file_id === file.file_id);
        const document = updated.files.find(item => item.id === file.file_id)?.document;
        if (!selection || !document) return file;
        return { ...file, fields: file.fields.map(field => {
          if (!canRetry(field) || !selection.columns.includes(field.source)) return field;
          const mapping = document.mappings.find(item => item.source_column === field.source);
          return mapping?.target_table && mapping.target_column ? { ...field, target: `${mapping.target_table}.${mapping.target_column}` } : field;
        }) };
      }));
      const failed = updated.files.some(file => selected.some(item => item.file_id === file.id) && file.document.llm?.error);
      setRetryMessage(failed ? 'AI mapping could not finish for some fields. Check the file messages below; your decisions were kept.' : 'AI mapping updated. Review and approve the new suggestions.');
    } catch (failure) { setError((failure as Error).message); setRetryMessage(''); }
  }
  function submit(event: React.FormEvent) {
    event.preventDefault(); setError('');
    if (files.some(file => !file.fields.some(field => field.decision === 'approved' && field.target) && !file.bindings.length && !file.calculations.length)) return setError('Each file needs approved fields or relationships. If a whole file is unrelated, start another upload without that file.');
    for (const [key, options] of Object.entries(segments)) {
      if (!options.enabled) continue;
      if (key === 'clv' && (source?.currency !== 'GBP' || !options.observation_date)) return setError('CLV requires verified GBP source data and an explicit observation date.');
      if (options.update_memberships && (!options.membership_threshold || !Number.isFinite(Number(options.membership_threshold)) || Number(options.membership_threshold) < 0 || (key === 'churn' && Number(options.membership_threshold) > 1))) return setError('Enter an explicit valid membership threshold for each selected audience policy.');
    }
    onSubmit(buildReview(files, segments));
  }
  return <form onSubmit={submit} className="review-form"><fieldset disabled={busy} className="review-fieldset"><Notice>Only approved mapped fields and explicitly selected relationship/calculation inputs continue. Identifiers and original amounts are protected. Preprocessing cannot be skipped.</Notice><ErrorNotice error={targets.error} retry={targets.refresh} /><div className="section-heading"><div><h2>Review field mapping</h2><p>Approved, ignored and manually edited fields are kept.</p></div><button type="button" className="button" disabled={busy || !files.some(file => file.fields.some(canRetry))} onClick={() => void retryMapping()}><RefreshCw size={15} />Retry AI mapping for all files</button></div>{retryMessage && <Notice>{retryMessage}</Notice>}<ErrorNotice error={error} />{files.map((file, index) => {
    const uploaded = batch.files[index]; const columns = uploaded.document.source?.columns || [];
    if (!uploaded.document.mappings?.length) return <section className="panel review-file" key={file.file_id}><div className="section-heading"><h2>{uploaded.name}</h2><Status value={uploaded.status === 'uploaded' ? 'pending' : uploaded.status} /></div><p>{uploaded.status === 'mapping' ? 'Mapping this file now… Results will appear here when it finishes.' : uploaded.status === 'mapping_failed' ? 'This file could not be mapped. Retry remaining files after the current operation finishes.' : 'Waiting for its turn. Completed files appear while the others continue.'}</p></section>;
    return <section className="panel review-file" key={file.file_id}><div className="section-heading"><div className="file-title"><span className="file-icon"><FileSpreadsheet size={21} /></span><div><h2>{uploaded.name}</h2><Status value={uploaded.status === 'mapped' && uploaded.document.llm?.error ? 'needs_review' : uploaded.status} /><p>{uploaded.rows.toLocaleString()} rows · {columns.length} columns detected</p></div></div><div className="button-row"><button type="button" className="button small-button" disabled={busy || !file.fields.some(canRetry)} onClick={() => void retryMapping(file.file_id)}><RefreshCw size={15} />Retry AI mapping for this file</button><button type="button" className="button small-button" disabled={busy} onClick={() => updateFile(index, current => ({ ...current, fields: current.fields.map(field => field.target ? { ...field, decision: 'approved' } : field) }))}><CheckCheck size={15} />Approve mapped fields</button></div></div>{uploaded.document.llm?.error && <p className="mapping-note">AI mapping issue: {uploaded.document.llm.error}. Existing suggestions are kept; you can retry or map fields manually.</p>}<div className="table-scroll"><table className="mapping-table"><thead><tr><th>Uploaded attribute</th><th>Detected destination</th><th>How it was detected</th><th>Your decision</th><th>AI mapping</th></tr></thead><tbody>{file.fields.map((field, j) => {
      const mapping: Mapping | undefined = uploaded.document.mappings.find(item => item.source_column === field.source);
      return <tr key={field.source}><td><b>{field.source}</b>{mapping?.requires?.length ? <small className="block amber-text">{mapping.requires.join(', ').replaceAll('_', ' ')}</small> : null}</td><td><select aria-label={`Destination for ${uploaded.name} ${field.source}`} value={field.target} disabled={busy} onChange={event => updateFile(index, current => ({ ...current, fields: current.fields.map((item, k) => k === j ? { ...item, target: event.target.value, decision: event.target.value ? 'approved' : 'pending', edited: true } : item) }))}><option value="">Choose a destination</option>{Object.entries(groups).map(([table, values]) => <optgroup key={table} label={table}>{values.map(value => <option value={value} key={value}>{value}</option>)}</optgroup>)}</select></td><td><span title={mapping?.explanation}>{mapping?.method === 'none' ? 'Needs your input' : mapping?.method || 'Manual'}</span>{mapping?.confidence != null && <small className="block muted">Confidence {Math.round(mapping.confidence * 100)}%</small>}</td><td><select aria-label={`Decision for ${uploaded.name} ${field.source}`} value={field.decision} disabled={busy} onChange={event => updateFile(index, current => ({ ...current, fields: current.fields.map((item, k) => k === j ? { ...item, decision: event.target.value } : item) }))}><option value="pending">Not approved</option><option value="approved" disabled={!field.target}>Approved</option><option value="ignored">Ignore primary mapping</option></select></td><td><button type="button" className="button small-button" aria-label={`Retry AI mapping for ${uploaded.name} ${field.source}`} disabled={busy || !canRetry(field)} onClick={() => void retryMapping(file.file_id, field.source)}><RefreshCw size={14} />Retry AI mapping</button></td></tr>;
    })}</tbody></table></div><details className="advanced-review"><summary><span>File relationships & advanced settings</span><ChevronDown size={16} /></summary><p className="small muted">Tell us which source keys connect your records. Matching IDs resolve within this store and source; files are never joined by row position.</p><div className="section-heading"><h3>Relationships</h3><button type="button" className="text-button" disabled={busy} onClick={() => updateFile(index, current => ({ ...current, bindings: [...current.bindings, { source_column: columns[0], target: RELATIONSHIPS[0] }] }))}><Plus size={14} />Add relationship</button></div>{file.bindings.map((binding, j) => <div className="editor-row" key={j}><label className="field">Source key<select value={binding.source_column} onChange={event => updateFile(index, current => ({ ...current, bindings: current.bindings.map((item, k) => k === j ? { ...item, source_column: event.target.value } : item) }))}>{columns.map(col => <option key={col}>{col}</option>)}</select></label><span className="editor-arrow">→</span><label className="field">Related field<select value={binding.target} onChange={event => updateFile(index, current => ({ ...current, bindings: current.bindings.map((item, k) => k === j ? { ...item, target: event.target.value } : item) }))}>{RELATIONSHIPS.map(value => <option key={value}>{value}</option>)}</select></label><button className="icon-button" type="button" aria-label="Remove relationship" onClick={() => updateFile(index, current => ({ ...current, bindings: current.bindings.filter((_, k) => k !== j) }))}><Trash2 size={16} /></button></div>)}<div className="section-heading"><h3>Explicit calculations</h3><button type="button" className="text-button" onClick={() => updateFile(index, current => ({ ...current, calculations: [...current.calculations, { operation: 'date', source_columns: [columns[0]], format: '' }] }))}><Plus size={14} />Add calculation</button></div>{file.calculations.map((calculation, j) => <div className="calculation-row" key={j}><label className="field">Operation<select value={calculation.operation} onChange={event => updateFile(index, current => ({ ...current, calculations: current.calculations.map((item, k) => k === j ? { ...item, operation: event.target.value, source_columns: event.target.value === 'multiply' ? [columns[0], columns[1] || columns[0]] : [columns[0]] } : item) }))}><option value="date">Extract order date → orders.order_date</option><option value="multiply">Multiply → order_items.sales_value</option><option value="channel_norm">Normalize channel → message_sends.channel_norm</option></select></label><div className="editor-row">{calculation.source_columns.map((col, position) => <label className="field" key={position}>Input {position + 1}<select value={col} onChange={event => updateFile(index, current => ({ ...current, calculations: current.calculations.map((item, k) => k === j ? { ...item, source_columns: item.source_columns.map((value, p) => p === position ? event.target.value : value) } : item) }))}>{columns.map(value => <option key={value}>{value}</option>)}</select></label>)}{calculation.operation === 'date' && <label className="field">Date format (optional)<input value={calculation.format} placeholder="e.g. %d/%m/%Y; blank for ISO" onChange={event => updateFile(index, current => ({ ...current, calculations: current.calculations.map((item, k) => k === j ? { ...item, format: event.target.value } : item) }))} /></label>}<button className="icon-button" type="button" aria-label="Remove calculation" onClick={() => updateFile(index, current => ({ ...current, calculations: current.calculations.filter((_, k) => k !== j) }))}><Trash2 size={16} /></button></div></div>)}<h3>Stable row identifiers</h3><p className="small muted">For exports with line/event IDs, select keys so changed files update existing records. Without keys, changed or reordered files become new occurrences.</p><div className="identity-grid">{OCCURRENCES.map(table => <label className="field" key={table}>{table}<select multiple value={file.identity_columns[table] || []} aria-label={`${uploaded.name} ${table} identity columns`} onChange={event => updateFile(index, current => ({ ...current, identity_columns: { ...current.identity_columns, [table]: Array.from(event.target.selectedOptions, option => option.value) } }))}>{columns.map(value => <option key={value}>{value}</option>)}</select></label>)}</div><label className="checkbox-line"><input type="checkbox" checked={file.deduplicate} onChange={event => updateFile(index, current => ({ ...current, deduplicate: event.target.checked }))} />Remove exact duplicate selected rows in this file</label><p className="small muted">Off by default: repeated purchases and events can be genuine. Hold Ctrl/Cmd to select or deselect multiple identity fields.</p></details></section>;
  })}<section className="panel"><div className="section-heading"><div><h2>Prepare your audiences</h2><p>Run predictions after saving. Membership needs an explicit policy.</p></div><ShieldCheck size={21} className="muted" /></div><div className="segment-settings">{['churn', 'clv'].map(key => { const option = segments[key]; const eligible = key !== 'clv' || source?.currency === 'GBP'; return <div key={key}><label className="checkbox-line"><input type="checkbox" checked={option.enabled} disabled={!eligible} onChange={event => updateSegment(key, { enabled: event.target.checked })} /><b>{key === 'churn' ? 'Churn risk' : 'Future high-value / CLV'}</b></label><p className="small muted">{key === 'churn' ? 'Uses available customer attributes. Missing evidence can make a prediction unavailable.' : eligible ? 'Predicts the next 90 days of positive purchase revenue in GBP.' : 'Requires verified GBP source data. No currency conversion is performed.'}</p>{option.enabled && <>{key === 'clv' && <label className="field">Source-local observation date<input type="date" required value={option.observation_date} onChange={event => updateSegment(key, { observation_date: event.target.value })} /></label>}<label className="checkbox-line"><input type="checkbox" checked={option.update_memberships} onChange={event => updateSegment(key, { update_memberships: event.target.checked })} />Update audience membership</label>{option.update_memberships && <label className="field">{key === 'churn' ? 'Probability threshold (0–1)' : 'Minimum predicted revenue (GBP)'}<input required type="number" min="0" max={key === 'churn' ? '1' : undefined} step="0.00000001" value={option.membership_threshold} onChange={event => updateSegment(key, { membership_threshold: event.target.value })} placeholder="Enter your chosen threshold" /><small>No threshold is chosen automatically. Customers at or above it become members.</small></label>}</>}</div>; })}</div></section><div className="review-footer"><div><b>{count} primary fields approved</b><p>Cleaning and validation are mandatory. Validated data will then be saved.</p></div><button className="button primary" disabled={busy || !targets.data}><ShieldCheck size={17} />{busy ? 'Processing your data…' : 'Approve & preprocess'}</button></div><ErrorNotice error={error} /></fieldset></form>;
}
