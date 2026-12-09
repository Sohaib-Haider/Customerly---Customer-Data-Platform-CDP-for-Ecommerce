import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

import { Check, CheckCheck, Pause, Play, MoreHorizontal, ChevronDown, ChevronLeft, ChevronRight, FileSpreadsheet, Plus, RefreshCw, RotateCcw, ShieldCheck, Trash2, ArrowRight } from 'lucide-react';

import { useResource } from '../hooks';

import { ErrorNotice, Notice, Status } from '../components/ui';

import type { Batch, Mapping, Row, Source, SuggestedLink, UploadFile } from '../types';
import { getUiState, MAPPING_TOOLTIPS, type MappingUiState } from '../mappingState';

const BUSY_REASON = 'Wait for the current action to finish';
const NO_CHANGES_REASON = 'No unsaved changes';



const RELATIONSHIPS = ['orders.customer_id', 'order_items.order_id', 'order_items.product_id', 'events.customer_id', 'events.product_id', 'message_sends.customer_id', 'message_sends.campaign_id', 'coupon_redemptions.customer_id', 'coupon_redemptions.campaign_id', 'causal_data.product_id'];

const OCCURRENCES = ['order_items', 'events', 'coupon_redemptions', 'causal_data'];

type FieldDecision = { source: string; target: string; decision: string; edited?: boolean; autoIgnored?: boolean; decisionEdited?: boolean };

type FileDecision = { file_id: string; fields: FieldDecision[]; bindings: { source_column: string; target: string }[]; calculations: { operation: string; source_columns: string[]; format: string }[]; identity_columns: Record<string, string[]>; deduplicate: boolean };

// The mapper marks the weaker of two columns that want one database column.
const clashFlagged = (mapping: Mapping) => !!mapping.review_note?.startsWith('target_collision:');
const CLASH_REASON = 'Two columns in a file use the same database column. Keep one.';

// Columns set to Import that share a database column: source -> the other sources.
export function importClashes(fields: FieldDecision[]) {
  const byTarget = new Map<string, string[]>();
  fields.forEach(field => { if (field.decision === 'approved' && field.target) byTarget.set(field.target, [...(byTarget.get(field.target) || []), field.source]); });
  const clashes = new Map<string, string[]>();
  byTarget.forEach(sources => { if (sources.length > 1) sources.forEach(source => clashes.set(source, sources.filter(other => other !== source))); });
  return clashes;
}

// Columns behind the last preprocessing error: file id -> CSV column -> { target, message }.
// Worked out from the saved review, which says which CSV column fed each database column.
/** Every error that stopped preprocessing, with its file and column(s) when they can be found. */
export function preprocessingErrors(batch: Batch) {
  if (batch.status !== 'validation_failed') return [];
  const raw = (batch.report as Row | undefined)?.errors;
  const list: Row[] = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  const valid = (value: unknown): boolean => !!value && value !== 'None';
  type Place = { fileId: string; name: string; sources: string[] };
  return list.filter(error => error?.detail).map(error => {
    const field = valid(error.field) && String(error.field).includes('.') ? String(error.field) : '';
    const [table, column] = field ? field.split('.') : ['', ''];
    const fileIds: string[] = valid(error.file_id) ? [String(error.file_id)] : (batch.review?.files || []).map((item: Row) => String(item.file_id));
    const places: Place[] = fileIds.map((fileId): Place | null => {
      const saved = (batch.review?.files || []).find((item: Row) => String(item.file_id) === fileId) || {};
      const matches = (item: Row) => item.target_table === table && item.target_column === column;
      const sameTable = (item: Row) => item.target_table === table;
      let sources: string[] = field ? [...(saved.set_targets || []).filter(matches).map((item: Row) => item.source_column),
        ...(saved.bindings || []).filter(matches).map((item: Row) => item.source_column),
        ...(saved.calculations || []).filter(matches).flatMap((item: Row) => item.source_columns || [])] : [];
      // No column holds this field (e.g. a missing calculation): point at the file's columns for that table.
      const tableOnly = field && !sources.length && !valid(error.file_id);
      if (tableOnly && !(saved.set_targets || []).some(sameTable)) return null;
      if (tableOnly) sources = [];
      return { fileId, name: batch.files.find(file => file.id === fileId)?.name || 'Unknown file', sources };
    }).filter((place): place is Place => !!place && (valid(error.file_id) || !!field));
    return { detail: String(error.detail), row: valid(error.row) ? String(error.row) : '', field, places };
  });
}

export function preprocessingIssues(batch: Batch) {
  const issues = new Map<string, Map<string, { target: string; message: string }>>();
  for (const error of preprocessingErrors(batch)) {
    const message = `${error.detail}${error.row ? ` (row ${error.row})` : ''}`;
    for (const place of error.places) {
      const columns = issues.get(place.fileId) || new Map();
      place.sources.forEach(source => columns.set(source, { target: error.field, message }));
      if (columns.size) issues.set(place.fileId, columns);
    }
  }
  return issues;
}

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

  })) };

}



export function aiMappingState(mapping?: Mapping) {
  const note = mapping?.review_note || '';
  const outcome = mapping?.ai_outcome || (note.startsWith('unsupported_schema:') ? 'no_schema_match'
    : note.startsWith('llm_error:') || note.startsWith('llm_unavailable:') ? 'request_failed'
    : mapping?.method === 'llm' ? mapping.target_table && mapping.target_column && mapping.status !== 'unmapped' ? 'mapped' : 'needs_review' : 'not_run');
  if (outcome === 'mapped') return { tone: 'success', text: 'AI Mapping' };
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



// Custom dropdown (a native <select> cannot style options): files whose AI mapping failed get a red border.
function FileMenu({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false); const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (!open) return; const close = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); }; document.addEventListener('mousedown', close); return () => document.removeEventListener('mousedown', close); }, [open]);
  return <div className="file-menu" ref={ref}><button type="button" className="file-menu-button" aria-label="File actions" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}><MoreHorizontal size={18} /></button>{open && <div className="file-menu-list" role="menu" onClick={() => setOpen(false)}>{children}</div>}</div>;
}

function FileFilter({ files, value, onChange }: { files: { id: string; name: string; reasons: string[]; failed: boolean }[]; value: string; onChange: (id: string) => void }) {
  const row = useRef<HTMLDivElement>(null);
  const slide = (by: number) => row.current?.scrollBy({ left: by, behavior: 'smooth' });
  return <div className="file-tabs-wrap"><button type="button" className="file-tabs-arrow" aria-label="Scroll files left" onClick={() => slide(-320)}><ChevronLeft size={16} /></button><div className="file-tabs" role="toolbar" aria-label="Files" ref={row}>
    <button type="button" className={`file-tab${!value ? ' active' : ''}`} aria-pressed={!value} onClick={() => onChange('')}>All ({files.length})</button>
    {files.map(file => <button type="button" key={file.id} title={file.reasons.length ? file.reasons.join(', ') : undefined}
      className={`file-tab${file.id === value ? ' active' : ''}${file.failed || file.reasons.length ? ' failed' : ''}`} aria-pressed={file.id === value} onClick={() => onChange(file.id)}>{file.name}</button>)}
  </div><button type="button" className="file-tabs-arrow" aria-label="Scroll files right" onClick={() => slide(320)}><ChevronRight size={16} /></button></div>;
}

export function ReviewForm({ batch, source, busy, onSubmit, onSaveReview, onDiscardReview, onRemap, onRetryColumn, onReset, onDirty, selectedFileId, onSelectFile, uiState, onToggleMapping, summary, heading }: { batch: Batch; source?: Source; busy: boolean; onSubmit: (review: Row) => void; onSaveReview?: (review: Row) => Promise<void>; onDiscardReview?: () => void; onRemap: (files: Row[], failedOnly?: boolean) => Promise<Batch>; onRetryColumn?: (fileId: string, column: string) => Promise<Row>; onReset?: () => void; onDirty?: () => void; initialFileId?: string; selectedFileId?: string; onSelectFile?: (fileId: string) => void; uiState?: MappingUiState; onToggleMapping?: (stop: boolean) => void; summary?: ReactNode; heading?: ReactNode }) {
  const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
  useEffect(() => { setActionsSlot(document.getElementById('page-actions-slot')); }, []);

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
      // A saved correction that differs from the mapping suggestion is the user's choice:
      // mark it edited so the document-sync effect below never replaces it with the suggestion.
      const suggested = mapping.target_table && mapping.target_column ? `${mapping.target_table}.${mapping.target_column}` : '';
      const edited = !!correction && target !== suggested;
      return { source: mapping.source_column, target, edited, autoIgnored, decisionEdited: !!approved || !!saved?.reject?.includes(mapping.source_column), decision: saved?.reject?.includes(mapping.source_column) ? 'ignored' : approved ? 'approved' : target && mapping.status !== 'unmapped' && !clashFlagged(mapping) ? 'approved' : 'ignored' };

    }), // Links and the channel calculation are worked out during mapping; a saved review keeps the user's own choices.
      bindings: (saved?.bindings || (document as Row).links?.links || []).map((item: Row) => ({ source_column: item.source_column, target: `${item.target_table}.${item.target_column}` })),

      calculations: (saved?.calculations || ((document as Row).links?.channel ? [(document as Row).links.channel] : [])).map((item: Row) => ({ operation: item.operation, source_columns: item.source_columns, format: item.format || '' })),

      identity_columns: saved?.identity_columns || {}, deduplicate: saved?.deduplicate || false };

  }));

  // Auto links already offered per file: a retry adds only links that are new,
  // so a link the user removed is not put back by the next poll.
  const seenLinks = useRef(new Map<string, Set<string>>(batch.files.map(file => [file.id,
    new Set(((file.document as Row)?.links?.links || []).map((link: Row) => `${link.source_column}>${link.target_table}.${link.target_column}`))])));
  const newLinks = (uploaded: UploadFile) => {
    const seen = seenLinks.current.get(uploaded.id) || new Set<string>();
    const links = ((uploaded.document as Row)?.links?.links || []) as Row[];
    const fresh = links.filter(link => !seen.has(`${link.source_column}>${link.target_table}.${link.target_column}`));
    seenLinks.current.set(uploaded.id, new Set([...seen, ...links.map(link => `${link.source_column}>${link.target_table}.${link.target_column}`)]));
    return fresh;
  };

  // New file results arrive through polling while the same form stays mounted.

  useEffect(() => {

    // Worked out once per update, outside the state updater (which may run twice).
    const added = new Map(batch.files.map(uploaded => [uploaded.id, newLinks(uploaded)]));
    setFiles(current => current.map(file => {

      const uploaded = batch.files.find(item => item.id === file.file_id);

      if (!uploaded?.document?.mappings) return file;

      return { ...file, fields: uploaded.document.mappings.map(mapping => {

        const old = file.fields.find(field => field.source === mapping.source_column);

        if (old?.edited) return old;

        const target = mapping.target_table && mapping.target_column ? `${mapping.target_table}.${mapping.target_column}` : '';
        const autoIgnored = !target && !mapping.review_note?.startsWith('pending:');
        return { source: mapping.source_column, target, autoIgnored,
          decision: old?.decisionEdited ? old.decision : target && mapping.status !== 'unmapped' && !clashFlagged(mapping) ? 'approved' : 'ignored',
          decisionEdited: old?.decisionEdited };

      }), bindings: [...file.bindings, ...(added.get(file.file_id) || [])
        .map((link: Row) => ({ source_column: link.source_column, target: `${link.target_table}.${link.target_column}` }))
        .filter(link => !file.bindings.some(binding => binding.target === link.target))] };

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

  const [openLinks, setOpenLinks] = useState<Set<string>>(() => new Set());

  // Links between files the server found missing, minus any the form already has.
  const pendingLinks = (uploaded: UploadFile, file: FileDecision) => (uploaded.suggested_links?.links || []).filter(link => {
    const target = `${link.target_table}.${link.target_column}`;
    if (!RELATIONSHIPS.includes(target) || file.bindings.some(binding => binding.target === target)) return false;
    if (file.fields.some(field => field.decision === 'approved' && field.target === target)) return false;
    return file.fields.find(field => field.source === link.source_column)?.decision !== 'ignored';
  });

  const addLinks = (index: number, links: SuggestedLink[]) => {
    updateFile(index, current => ({ ...current, bindings: [...current.bindings, ...links
      .map(link => ({ source_column: link.source_column, target: `${link.target_table}.${link.target_column}` }))
      .filter((link, position, all) => !current.bindings.some(binding => binding.target === link.target) && all.findIndex(item => item.target === link.target) === position)] }));
    setOpenLinks(old => new Set(old).add(files[index].file_id));
  };

  const updateSegment = (key: string, values: Partial<SegmentSettings>) => { onDirty?.(); setDirty(true); setSegments(old => ({ ...old, [key]: { ...old[key], ...values } })); };

  const count = files.reduce((total, file) => total + file.fields.filter(field => field.decision === 'approved').length, 0);

  const canRetry = (field: FieldDecision) => !field.target;

  // No selection shows every file stacked; a selection shows only that file.
  const visibleFileId = selectedFileId && batch.files.some(file => file.id === selectedFileId) ? selectedFileId : undefined;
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
  const prepIssues = useMemo(() => preprocessingIssues(batch), [batch]);
  // A preprocessing issue stays on a column only while it still imports to the same target.
  const prepIssue = (fileId: string, field: FieldDecision) => {
    const issue = prepIssues.get(fileId)?.get(field.source);
    return issue && field.decision === 'approved' && field.target === issue.target ? issue : undefined;
  };
  const prepIssueList = files.flatMap(file => file.fields.filter(field => prepIssue(file.file_id, field)).map(field => ({ fileId: file.file_id, column: field.source })));
  async function retryPrepIssues() {
    for (const issue of prepIssueList) await retryColumn(issue.fileId, issue.column);
  }

  // A failed column you chose to skip (or mapped yourself) is settled, not an open failure.
  // The automatic Skip on a failed column is not a choice, so it still counts.
  const openFailure = (fileId: string, field: FieldDecision) => !(field.decision === 'ignored' && field.decisionEdited) && failedMapping(fileId, field);
  const failedRows = batch.files.reduce((total, file) => total + (file.document.mappings || []).filter((row: Row) => row.ai_outcome === 'request_failed').length, 0);
  const ui = uiState ?? getUiState(batch.activity?.run_state ?? (batch.activity?.can_resume && batch.activity?.stage === 'mapping' ? 'interrupted' : 'finished'), batch.activity?.counts, batch.activity?.resumable);
  // Explain every disabled action instead of leaving the button silently inert.
  const mappingReason = ui.runState === 'running' ? MAPPING_TOOLTIPS.running : ui.runState === 'interrupted' ? MAPPING_TOOLTIPS.interrupted : undefined;
  const clashCount = files.reduce((total, file) => total + importClashes(file.fields).size, 0);
  const saveBlockedReason = busy ? BUSY_REASON : mappingReason ?? (clashCount ? CLASH_REASON : !dirty ? NO_CHANGES_REASON : undefined);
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

        // Retry is allowed on every column: its fresh result replaces the current one.
        fields: file.fields.map(field => field.source !== column ? field :

          result.mapping.target_table && result.mapping.target_column ? { ...field,

            target: `${result.mapping.target_table}.${result.mapping.target_column}`, autoIgnored: false, edited: false,
            decision: field.decisionEdited ? field.decision : clashFlagged(result.mapping) ? 'ignored' : 'approved' } : field) })));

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

    setError(''); setRetryMessage('Retrying…');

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

      setRetryMessage(failed ? 'Retry could not finish for some fields. Check the file messages below; your decisions were kept.' : 'Mapping updated. Check the results.');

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


    if (clashCount) return setError(CLASH_REASON);

    onSubmit(buildReview(files, segments));

  }

  // Why a file needs the user's attention (shown only while its section is closed).
  const attentionReasons = (file: FileDecision, uploaded: UploadFile) => {
    const reasons: string[] = [];
    const failed = file.fields.filter(field => openFailure(file.file_id, field)).length;
    if (uploaded.status === 'mapping_failed') reasons.push('mapping unfinished');
    if (uploaded.document.llm?.error) reasons.push('AI issue');
    if (failed) reasons.push(`${failed} failed column${failed === 1 ? '' : 's'}`);
    const prep = file.fields.filter(field => prepIssue(file.file_id, field)).length;
    if (prep) reasons.push(`${prep} preprocessing issue${prep === 1 ? '' : 's'}`);
    const clashing = importClashes(file.fields).size;
    if (clashing) reasons.push(`${clashing} clashing columns`);
    const links = uploaded.document.mappings?.length ? pendingLinks(uploaded, file).length : 0;
    if (links) reasons.push(`${links} missing link${links === 1 ? '' : 's'}`);
    if (uploaded.suggested_links?.ambiguous?.length) reasons.push('link to choose');
    if (((uploaded.document as Row).links?.needs_you || []).length) reasons.push('needs your decision');
    return reasons;
  };

  return <form onSubmit={submit} className="review-form"><fieldset className="review-fieldset"><ErrorNotice error={targets.error} retry={targets.refresh} />{!actionsSlot && <div className="mapping-head-row"><span />{<div className="mapping-actions-menu" ref={actionsRef}><button type="button" className={`button primary mapping-more-button${ui.moreActionsPulse ? ' has-failures' : ''}${actionsOpen ? ' is-open' : ''}`} aria-haspopup="menu" aria-expanded={actionsOpen} onClick={() => setActionsOpen(open => !open)}>More actions <ChevronDown size={15} />{failedFileCount > 0 && <span className="mapping-failure-count">{failedFileCount}</span>}</button>{actionsOpen && <div className="mapping-actions-dropdown" role="menu"><button type="button" role="menuitem" title={ui.retryAll.tooltip} disabled={!(ui.retryAll.enabled || (ui.runState === 'finished' && failedRows > 0)) || busy} onClick={() => { setActionsOpen(false); void retryMapping(undefined, undefined, true); }}><RefreshCw size={16} /><span>Retry failed</span><small>{ui.runState === 'running' ? 'Wait for mapping to finish' : ui.runState === 'interrupted' ? 'Resume mapping first' : (ui.failedCount || failedRows) ? `${Math.max(ui.failedCount, failedRows)} failed columns` : 'No failed files right now'}</small></button><button type="button" role="menuitem" disabled={busy || !prepIssueList.length || !onRetryColumn || ui.runState !== 'finished'} onClick={() => { setActionsOpen(false); void retryPrepIssues(); }}><ShieldCheck size={16} /><span>Retry preprocessing issues</span><small>{prepIssueList.length ? `${prepIssueList.length} column${prepIssueList.length === 1 ? '' : 's'} stopped preprocessing` : 'No preprocessing issues'}</small></button>{onToggleMapping && (() => { const job = batch.activity?.job; const stopped = !!batch.activity?.stopped; const running = (!!job && ['queued', 'running'].includes(job.status) && ['map', 'remap'].includes(job.kind)) || batch.activity?.run_state === 'running'; return (stopped || running) && <button type="button" role="menuitem" onClick={() => { setActionsOpen(false); onToggleMapping(!stopped); }}>{stopped ? <Play size={16} /> : <Pause size={16} />}<span>{stopped ? 'Resume mapping' : 'Stop mapping'}</span><small>{stopped ? 'Continue from where it stopped' : 'Pause until you resume'}</small></button>; })()}<button type="button" role="menuitem" className="reset-action" disabled={!onReset} onClick={() => { setActionsOpen(false); onReset?.(); }}><RotateCcw size={16} /><span>Reset all mapping</span><small>Maps every file again from the start</small></button></div>}</div>}</div>}{summary}{actionsSlot && createPortal(<div className="mapping-actions-menu" ref={actionsRef}><button type="button" className={`button primary mapping-more-button${ui.moreActionsPulse ? ' has-failures' : ''}${actionsOpen ? ' is-open' : ''}`} aria-haspopup="menu" aria-expanded={actionsOpen} onClick={() => setActionsOpen(open => !open)}>More actions <ChevronDown size={15} />{failedFileCount > 0 && <span className="mapping-failure-count">{failedFileCount}</span>}</button>{actionsOpen && <div className="mapping-actions-dropdown" role="menu"><button type="button" role="menuitem" title={ui.retryAll.tooltip} disabled={!(ui.retryAll.enabled || (ui.runState === 'finished' && failedRows > 0)) || busy} onClick={() => { setActionsOpen(false); void retryMapping(undefined, undefined, true); }}><span>Retry failed</span><small>{ui.runState === 'running' ? 'Wait for mapping to finish' : ui.runState === 'interrupted' ? 'Resume mapping first' : (ui.failedCount || failedRows) ? `${Math.max(ui.failedCount, failedRows)} failed columns` : 'No failed files right now'}</small></button><button type="button" role="menuitem" disabled={busy || !prepIssueList.length || !onRetryColumn || ui.runState !== 'finished'} onClick={() => { setActionsOpen(false); void retryPrepIssues(); }}><span>Retry preprocessing issues</span><small>{prepIssueList.length ? `${prepIssueList.length} column${prepIssueList.length === 1 ? '' : 's'} stopped preprocessing` : 'No preprocessing issues'}</small></button>{onToggleMapping && (() => { const job = batch.activity?.job; const stopped = !!batch.activity?.stopped; const running = (!!job && ['queued', 'running'].includes(job.status) && ['map', 'remap'].includes(job.kind)) || batch.activity?.run_state === 'running'; return (stopped || running) && <button type="button" role="menuitem" onClick={() => { setActionsOpen(false); onToggleMapping(!stopped); }}><span>{stopped ? 'Resume mapping' : 'Stop mapping'}</span><small>{stopped ? 'Continue from where it stopped' : 'Pause until you resume'}</small></button>; })()}<button type="button" role="menuitem" className="reset-action" disabled={!onReset} onClick={() => { setActionsOpen(false); onReset?.(); }}><span>Reset all mapping</span><small>Maps every file again from the start</small></button></div>}</div>, actionsSlot)}<div className="mapping-toolbar">{onSelectFile && batch.files.length > 1 ? <FileFilter value={visibleFileId || ''} onChange={onSelectFile} files={batch.files.map(file => { const decision = files.find(item => item.file_id === file.id); const reasons = decision ? attentionReasons(decision, file) : []; return { id: file.id, name: file.name, reasons, failed: reasons.length > 0 }; })} /> : <span />}</div>{preprocessingErrors(batch).length > 0 && <section className="notice prep-failure" role="alert"><div><b>Preprocessing stopped because of:</b>{preprocessingErrors(batch).map((error, i) => <div key={i} className="prep-failure-item"><p>{error.detail}{error.row ? ` · row ${error.row}` : ''}{error.field ? ` · field ${error.field}` : ''}</p>{error.places.length ? <ul>{error.places.map(place => <li key={place.fileId}><b>{place.name}</b>{place.sources.length ? ` → column ${place.sources.map(source => `"${source}"`).join(', ')}` : ' (no column holds this field)'}</li>)}</ul> : <p className="small">This check covers the whole upload, not one file.</p>}</div>)}</div></section>}{retryMessage && <Notice>{retryMessage}</Notice>}<ErrorNotice error={error} />{(() => {
    const shownFiles = files.map((file, index) => ({ file, index, uploaded: batch.files.find(item => item.id === file.file_id) }))
      .filter(item => item.uploaded && (!visibleFileId || item.file.file_id === visibleFileId));
    const groups = shownFiles.map(item => ({ ...item, missing: pendingLinks(item.uploaded!, item.file), ambiguous: item.uploaded!.suggested_links?.ambiguous || [],
      notes: ((item.uploaded!.document as Row).links?.needs_you || []) as string[] })).filter(group => group.missing.length || group.ambiguous.length || group.notes.length);
    const total = groups.reduce((sum, group) => sum + group.missing.length, 0);
    const allMapped = shownFiles.every(item => item.uploaded!.document.mappings?.length);
    return <section className="panel links-panel" aria-label="File connections"><div className="section-heading"><div><h2>{groups.length ? 'Connections to fix' : 'File connections'}</h2></div>{total > 0 && <button type="button" className="button primary small-button" disabled={busy} onClick={() => groups.forEach(group => { if (group.missing.length) addLinks(group.index, group.missing); })}><Plus size={15} />Add all {total} link{total === 1 ? '' : 's'}</button>}</div>
      {!groups.length ? <p className="muted">{allMapped ? 'Every file is connected to the records it belongs to (orders to customers, items to orders, and so on).' : 'Connections show up here as each file finishes mapping.'}</p> : groups.map(group => <div className="links-group links-error" key={group.file.file_id} aria-label={`Links for ${group.uploaded!.name}`}><h3>{group.uploaded!.name}</h3><ul>
        {group.missing.map(link => <li key={`${link.target_table}.${link.target_column}`}><b>{link.source_column}</b> → {link.target_table}.{link.target_column} <span className="muted">(each {link.target_table} row to its {link.parent_table})</span> <button type="button" className="text-button" disabled={busy} onClick={() => addLinks(group.index, [link])}><Plus size={14} />Add</button></li>)}
        {group.ambiguous.map(item => <li key={`${item.target_table}:${item.parent_table}`}>Choose how <b>{item.source_column}</b> links {item.target_table} to {item.parent_table}: {item.options.map(option => `${item.target_table}.${option}`).join(' or ')}. Set it under File relationships.</li>)}
        {group.notes.map(note => <li key={note} className="links-note">{note}</li>)}
      </ul></div>)}{(() => { const done = shownFiles.flatMap(item => item.file.bindings.filter(binding => binding.source_column && binding.target).map(binding => ({ file: item.uploaded!.name, ...binding }))); return done.length > 0 && <div className="links-group links-ok" aria-label="Connected"><h3>Connected</h3><ul>{done.map(link => <li key={`${link.file}:${link.source_column}:${link.target}`}><span className="links-ok-icon"><Check size={13} strokeWidth={3} /></span><div><b>{link.source_column} → {link.target}</b><small>{link.file}</small></div></li>)}</ul></div>; })()}</section>;
  })()}{files.map((file, index) => ({ file, index })).filter(item => !visibleFileId || item.file.file_id === visibleFileId).sort((a, b) => {

    const rank = (id: string) => { const status = batch.files.find(item => item.id === id)?.status; return status === 'mapped' ? 0 : status === 'mapping' ? 1 : status === 'mapping_failed' ? 2 : 3; };

    return rank(a.file.file_id) - rank(b.file.file_id) || a.index - b.index;

  }).map(({ file, index }) => {

    const uploaded = batch.files.find(item => item.id === file.file_id)!; const columns = uploaded.document.source?.columns || [];

    if (!uploaded.document.mappings?.length) return <details open className={`panel review-file${attentionReasons(file, uploaded).length ? ' needs-attention' : ''}`} id={`file-panel-${file.file_id}`} aria-label={uploaded.name} key={file.file_id}><summary className="review-file-summary"><b>{uploaded.name}</b><span className="muted"> · {uploaded.rows.toLocaleString()} rows</span>{attentionReasons(file, uploaded).length > 0 && <span className="attention-badge">Needs attention · {attentionReasons(file, uploaded).join(' · ')}</span>}</summary><div className="section-heading"><h2>{uploaded.name}</h2><Status value={uploaded.status === 'uploaded' ? 'pending' : uploaded.status} /></div><p>{uploaded.status === 'mapping' ? 'Mapping this file now… Results will appear here when it finishes.' : uploaded.status === 'mapping_failed' ? 'Mapping paused after bounded attempts. Resume mapping retries unfinished columns only.' : 'Waiting for its turn. Completed files appear while the others continue.'}</p></details>;

    return <details open className={`panel review-file${attentionReasons(file, uploaded).length ? ' needs-attention' : ''}`} id={`file-panel-${file.file_id}`} aria-label={uploaded.name} key={file.file_id}><summary className="review-file-summary"><b>{uploaded.name}</b><span className="muted"> · {uploaded.rows.toLocaleString()} rows</span>{attentionReasons(file, uploaded).length > 0 && <span className="attention-badge">Needs attention · {attentionReasons(file, uploaded).join(' · ')}</span>}</summary><div className="file-head"><span className="file-icon"><FileSpreadsheet size={18} /></span><h2>{uploaded.name}</h2><Status value={uploaded.status === 'mapped' && uploaded.document.llm?.error ? 'needs_review' : uploaded.status} /><span className="file-meta">{uploaded.rows.toLocaleString()} rows · {columns.length} columns{uploaded.document.mapping_progress?.pending_columns.length ? ` · ${uploaded.document.mapping_progress.pending_columns.length} unfinished` : ''}</span><FileMenu><button type="button" role="menuitem" title={ui.retryAll.tooltip} disabled={busy || !ui.retryAll.enabled || !file.fields.some(field => openFailure(file.file_id, field))} onClick={() => void retryMapping(file.file_id, undefined, true)}><RefreshCw size={14} />Retry failed columns</button><button type="button" role="menuitem" title={ui.runState === 'running' ? 'Wait for mapping to finish' : ui.runState === 'interrupted' ? 'Resume mapping first' : undefined} disabled={busy || ui.runState !== 'finished' || !file.fields.some(field => canRetry(field) && !field.target)} onClick={() => void retryMapping(file.file_id)}><RefreshCw size={14} />Retry unmatched columns</button><button type="button" role="menuitem" disabled={busy} onClick={() => updateFile(index, current => ({ ...current, fields: current.fields.map(field => field.target ? { ...field, decision: 'approved', decisionEdited: true } : field) }))}><CheckCheck size={14} />Import all matched</button></FileMenu></div>{uploaded.document.llm?.error && <p className="mapping-note">AI mapping issue: {uploaded.document.llm.error}. Existing suggestions are kept; you can retry or map fields manually.</p>}<div className="table-scroll"><table className="mapping-table"><colgroup><col style={{ width: '19%' }} /><col style={{ width: '4%' }} /><col style={{ width: '29%' }} /><col style={{ width: '20%' }} /><col style={{ width: '14%' }} /><col style={{ width: '14%' }} /></colgroup><thead><tr><th>CSV column</th><th aria-label="Maps to"></th><th>Database column</th><th>Status</th><th>Decision</th><th>Action</th></tr></thead><tbody>{file.fields.map((field, j) => {

      const mapping: Mapping | undefined = columnResults[`${file.file_id}:${field.source}`] || uploaded.document.mappings.find(item => item.source_column === field.source);

      const appearance = mappingAppearance(mapping, field);

      const aiState = aiMappingState(mapping);
      const confidence = mapping?.confidence != null && Number.isFinite(mapping.confidence) ? Math.round(Math.min(1, Math.max(0, mapping.confidence)) * 100) : null;
      const fileCompleted = ['mapped', 'reviewed', 'validated', 'validation_failed', 'saved'].includes(uploaded.status);
      const retryUi = ui.columnRetry(fileCompleted, mapping?.retry_count ?? 0, mapping?.confidence);
      const clash = importClashes(file.fields).get(field.source);
      const issue = prepIssue(file.file_id, field);
      return <tr key={field.source} className={`mapping-row${clash ? ' clash' : ''}${issue ? ' prep-issue' : ''}`}><td><b>{field.source}</b></td><td className="mapping-direction" aria-hidden="true">→</td><td><select aria-label={`Destination for ${uploaded.name} ${field.source}`} value={field.target} disabled={busy} onChange={event => updateFile(index, current => ({ ...current, fields: current.fields.map((item, k) => k === j ? { ...item, target: event.target.value, decision: event.target.value ? 'approved' : 'ignored', autoIgnored: false, edited: true } : item) }))}><option value="">Choose a destination</option>{Object.entries(groups).map(([table, values]) => <optgroup key={table} label={table}>{values.map(value => <option value={value} key={value}>{value}</option>)}</optgroup>)}</select>{clash && <small className="clash-note" role="alert">Also used by {clash.map(name => `'${name}'`).join(', ')}</small>}{issue && <small className="clash-note">Preprocessing stopped here: {issue.message}</small>}</td><td>{aiState ? <div title={mapping?.ai_message || mapping?.explanation}><span className={`mapping-outcome ${aiState.tone}`}>{aiState.text}</span><small className="block muted mapping-outcome-detail">{aiState.detail}</small></div> : <span className={mapping?.method === 'exact' || mapping?.method === 'alias' ? `mapping-outcome ${mapping.method}` : undefined} title={mapping?.explanation}>{mapping?.method === 'exact' ? 'Exact' : mapping?.method === 'alias' ? 'Alias' : mapping?.method === 'none' ? 'Not mapped' : mapping?.method || 'Manual'}</span>}{confidence !== null && <div className="mapping-confidence"><small>Confidence {confidence}%</small><div className="mapping-confidence-track" role="progressbar" aria-label={`Mapping confidence for ${uploaded.name} ${field.source}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={confidence}><span className={confidence >= 90 ? 'high' : confidence >= 70 ? 'medium' : 'low'} style={{ width: `${confidence}%` }} /></div></div>}</td><td><select aria-label={`Decision for ${uploaded.name} ${field.source}`} value={field.decision} disabled={busy} onChange={event => updateFile(index, current => ({ ...current, fields: current.fields.map((item, k) => k === j ? { ...item, decision: event.target.value, autoIgnored: false, decisionEdited: true } : item) }))}><option value="approved" disabled={!field.target}>Import</option><option value="ignored">Skip</option></select></td><td>{retryUi.visible ? <button type="button" className="button small-button" aria-label={`Retry ${uploaded.name} ${field.source}`} title={retryUi.tooltip} disabled={!onRetryColumn || busy || retrying.includes(`${file.file_id}:${field.source}`) || !retryUi.enabled} onClick={() => void retryColumn(file.file_id, field.source)}><RefreshCw size={14} />{retrying.includes(`${file.file_id}:${field.source}`) ? 'Retrying…' : 'Retry'}</button> : null}</td></tr>;

    })}</tbody></table></div><fieldset disabled={busy}><details className="advanced-review" open={openLinks.has(file.file_id) || undefined} onToggle={event => { const open = event.currentTarget.open; setOpenLinks(old => { const next = new Set(old); if (open) next.add(file.file_id); else next.delete(file.file_id); return next; }); }}><summary><span>Advanced settings</span><ChevronDown size={16} /></summary><div className="section-heading"><h3>Relationships</h3><button type="button" className="text-button" disabled={busy} onClick={() => updateFile(index, current => ({ ...current, bindings: [...current.bindings, { source_column: columns[0], target: RELATIONSHIPS[0] }] }))}><Plus size={14} />Add</button></div>{file.bindings.map((binding, j) => <div className="editor-row" key={j}><label className="field">Source key<select value={binding.source_column} onChange={event => updateFile(index, current => ({ ...current, bindings: current.bindings.map((item, k) => k === j ? { ...item, source_column: event.target.value } : item) }))}>{columns.map(col => <option key={col}>{col}</option>)}</select></label><span className="editor-arrow">→</span><label className="field">Related field<select value={binding.target} onChange={event => updateFile(index, current => ({ ...current, bindings: current.bindings.map((item, k) => k === j ? { ...item, target: event.target.value } : item) }))}>{RELATIONSHIPS.map(value => <option key={value}>{value}</option>)}</select></label><button className="icon-button" type="button" aria-label="Remove relationship" onClick={() => updateFile(index, current => ({ ...current, bindings: current.bindings.filter((_, k) => k !== j) }))}><Trash2 size={16} /></button></div>)}<div className="section-heading"><h3>Calculations</h3><button type="button" className="text-button" onClick={() => updateFile(index, current => ({ ...current, calculations: [...current.calculations, { operation: 'date', source_columns: [columns[0]], format: '' }] }))}><Plus size={14} />Add</button></div>{file.calculations.map((calculation, j) => <div className="calculation-row" key={j}><label className="field">Operation<select value={calculation.operation} onChange={event => updateFile(index, current => ({ ...current, calculations: current.calculations.map((item, k) => k === j ? { ...item, operation: event.target.value, source_columns: event.target.value === 'multiply' ? [columns[0], columns[1] || columns[0]] : [columns[0]] } : item) }))}><option value="date">Extract order date → orders.order_date</option><option value="multiply">Multiply → order_items.sales_value</option><option value="channel_norm">Normalize channel → message_sends.channel_norm</option></select></label><div className="editor-row">{calculation.source_columns.map((col, position) => <label className="field" key={position}>Input {position + 1}<select value={col} onChange={event => updateFile(index, current => ({ ...current, calculations: current.calculations.map((item, k) => k === j ? { ...item, source_columns: item.source_columns.map((value, p) => p === position ? event.target.value : value) } : item) }))}>{columns.map(value => <option key={value}>{value}</option>)}</select></label>)}{calculation.operation === 'date' && <label className="field">Date format (optional)<input value={calculation.format} placeholder="e.g. %d/%m/%Y; blank for ISO" onChange={event => updateFile(index, current => ({ ...current, calculations: current.calculations.map((item, k) => k === j ? { ...item, format: event.target.value } : item) }))} /></label>}<button className="icon-button" type="button" aria-label="Remove calculation" onClick={() => updateFile(index, current => ({ ...current, calculations: current.calculations.filter((_, k) => k !== j) }))}><Trash2 size={16} /></button></div></div>)}<div className="section-heading"><h3 title="Pick ID columns so rows already imported are skipped. Ctrl/Cmd-click to select several.">Row ID columns</h3><span className="adv-hint">Optional · Ctrl/Cmd-click for several</span></div><div className="identity-grid">{OCCURRENCES.map(table => <label className="field" key={table}>{table}<select multiple value={file.identity_columns[table] || []} aria-label={`${uploaded.name} ${table} identity columns`} onChange={event => updateFile(index, current => ({ ...current, identity_columns: { ...current.identity_columns, [table]: Array.from(event.target.selectedOptions, option => option.value) } }))}>{columns.map(value => <option key={value}>{value}</option>)}</select></label>)}</div></details></fieldset></details>;

  })}{!['saved', 'completed', 'segments_pending', 'segments_failed'].includes(batch.status) && <div className="review-footer" title={`${count} columns selected for import`}><div className="button-row review-actions">{dirty && onSaveReview && <button type="button" className="button primary" title={saveBlockedReason} disabled={!!saveBlockedReason} onClick={() => void saveReview()}>Save</button>}{dirty && onDiscardReview && <button type="button" className="button" title={busy ? BUSY_REASON : undefined} disabled={busy} onClick={onDiscardReview}>Discard</button>}{!dirty && ui.runState === 'finished' && ui.failedCount === 0 && <button className="button primary" title={checkBlockedReason} disabled={!!checkBlockedReason}>Continue to preprocessing<ArrowRight size={16} /></button>}</div></div>}<ErrorNotice error={error} /></fieldset></form>;

}



