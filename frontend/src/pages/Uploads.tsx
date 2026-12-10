import { useEffect, useRef, useState } from 'react';
import { PreprocessingRun } from '../components/PreprocessingRun';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Check, CircleCheck, Clock3, CloudUpload, Download, FileSpreadsheet, Folder, Search, LoaderCircle, Play, Plus, RefreshCw, RotateCcw, ShieldCheck, Square, Trash2, X } from 'lucide-react';
import { useConnection } from '../connection';
import { useResource } from '../hooks';
import { recallBatchPage, rememberBatchPage } from '../pageCache';
import { ApiError, NetworkError } from '../api';
import { BACK_ONLINE_EVENT } from '../offline';
import { date, display, label, number } from '../format';
import { Badge, ConnectionRequired, Empty, ErrorNotice, Loading, Modal, Notice, PageHeader, Pagination, Status, SuccessDialog } from '../components/ui';
import { DataIllustration } from '../components/illustrations';
import { ReviewForm } from './Review';
import { getUiState } from '../mappingState';
import type { Activity, Batch, BatchStatus, Page, Row, Source } from '../types';

export function Uploads() {
  const sources = useResource<{ sources: Source[] }>('/api/ingestion/sources/');
  const [currencyFor, setCurrencyFor] = useState<Source | null>(null);
  return <><PageHeader eyebrow="YOUR DATA FOUNDATION" title="Sources" description="Choose a source to view its uploaded CSVs, mapping history and preprocessing results."><Link className="button primary" to="/uploads/new"><Plus size={17} />Add source / upload</Link></PageHeader><ConnectionRequired><ErrorNotice error={sources.error} retry={sources.refresh} />{sources.loading && !sources.data ? <Loading text="Loading sources…" /> : sources.data?.sources.length ? <div className="source-cards">{sources.data.sources.map(source => <div className="source-card-wrap" key={source.id}><Link className="panel source-card" to={`/sources/${source.id}/files`}><span className="file-icon"><FileSpreadsheet size={22} /></span><div><h2>{source.name}</h2><p>{source.namespace} · {source.currency || 'Currency not declared'}</p></div><ArrowRight size={18} /></Link>{!source.currency && <button type="button" className="button" onClick={() => setCurrencyFor(source)}>Set currency</button>}</div>)}</div> : <Empty title="Connect your first source" action={<Link className="button primary" to="/uploads/new">Add source</Link>}>Each source keeps its related CSV uploads together.</Empty>}</ConnectionRequired>{currencyFor && <SetCurrencyDialog source={currencyFor} onClose={() => setCurrencyFor(null)} onSaved={() => { setCurrencyFor(null); sources.refresh(); }} />}</>;
}

// Older sources were allowed without a currency; revenue KPIs and CLV need it. It can be set once.
export function SetCurrencyDialog({ source, onClose, onSaved }: { source: Source; onClose: () => void; onSaved: () => void }) {
  const { api } = useConnection();
  const [code, setCode] = useState(''); const [confirming, setConfirming] = useState(false); const [saving, setSaving] = useState(false); const [error, setError] = useState('');
  async function save() {
    setSaving(true); setError('');
    try { await api.patch(`/api/ingestion/sources/${source.id}/`, { currency: code }); onSaved(); }
    catch (failure) { setError((failure as Error).message); setConfirming(false); }
    finally { setSaving(false); }
  }
  return <Modal title={`Set the currency of ${source.name}`} onClose={onClose}>
    {confirming ? <><p>This can't be changed later. Confirm: <b>{code}</b>?</p>
      <div className="button-row"><button type="button" className="button" disabled={saving} onClick={() => setConfirming(false)}>Back</button><button type="button" className="button primary" disabled={saving} onClick={() => void save()}>{saving ? 'Saving…' : `Yes, use ${code}`}</button></div></>
    : <form onSubmit={event => { event.preventDefault(); setConfirming(true); }}>
      <p>Revenue KPIs and CLV predictions need the currency your CSV amounts are in. No conversion is applied to your saved data.</p>
      <label className="field">Source currency<input autoFocus required value={code} onChange={event => setCode(event.target.value.toUpperCase())} placeholder="GBP, USD, PKR…" maxLength={3} pattern="[A-Z]{3}" /></label>
      <ErrorNotice error={error} />
      <div className="button-row"><button type="button" className="button" onClick={onClose}>Cancel</button><button className="button primary">Continue</button></div>
    </form>}
  </Modal>;
}

export function NewUpload() {
  const [uploadQuery] = useSearchParams();
  const { api } = useConnection(); const sources = useResource<{ sources: Source[]; upload_limits?: { max_files: number; max_batch_bytes: number; max_file_bytes: number; max_rows_per_file: number } }>('/api/ingestion/sources/'); const navigate = useNavigate();
  const limits = sources.data?.upload_limits || { max_files: 50, max_batch_bytes: 100 * 1024 * 1024, max_file_bytes: 5 * 1024 * 1024, max_rows_per_file: 10000 };
  const mib = (bytes: number) => bytes / (1024 * 1024);
  const [sourceId, setSourceId] = useState(uploadQuery.get('source') || ''); const [creating, setCreating] = useState(false); const [sourceName, setSourceName] = useState(''); const [namespace, setNamespace] = useState(''); const [currency, setCurrency] = useState(''); const [profile, setProfile] = useState('generic');
  const [transfer, setTransfer] = useState<{ loaded: number; total: number; percent: number }[]>([]);
  const [uploadState, setUploadState] = useState<'ready' | 'uploading' | 'failed'>('ready');
  const [files, setFiles] = useState<File[]>([]); const [dragging, setDragging] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const input = useRef<HTMLInputElement>(null); const requestKey = useRef<string>(crypto.randomUUID());
  const [draft, setDraft] = useState<{ request_key: string; manifest: string; batch_id?: string } | null>(null);
  const manifest = (selected: File[]) => JSON.stringify(selected.map(file => [file.name, file.size, file.lastModified]).sort());
  const draftKey = `customerly.upload-intent.${sourceId}`;
  useEffect(() => {
    setDraft(null);
    if (!sourceId) return;
    try { const saved = JSON.parse(localStorage.getItem(`customerly.upload-intent.${sourceId}`) || 'null');
      if (saved?.request_key && typeof saved.manifest === 'string') { setDraft(saved); requestKey.current = saved.request_key; }
    } catch { /* Upload still works when browser storage is unavailable. */ }
  }, [sourceId]);
  async function resumeUpload() {
    if (!draft) return;
    setBusy(true); setError('');
    try {
      const previous = await api.get<Page>(`/api/ingestion/batches/?request_key=${encodeURIComponent(draft.request_key)}&limit=1`);
      if (previous.results[0]) navigate(`/uploads/${previous.results[0].id}`);
      else setError('No completed upload was found. Reselect the same CSV files and upload again; the saved request key prevents duplicate batches.');
    } catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }
  const addFiles = (incoming: File[]) => {
    const next = [...files, ...incoming];
    if (next.length > limits.max_files) return setError(`A batch supports at most ${limits.max_files} files.`);
    if (next.some(file => !/\.csv$/i.test(file.name))) return setError('Choose CSV files with a .csv extension. The backend will validate their contents.');
    if (next.some(file => file.size > limits.max_file_bytes)) return setError(`Each CSV must be no larger than ${mib(limits.max_file_bytes)} MiB.`);
    if (next.reduce((sum, file) => sum + file.size, 0) > limits.max_batch_bytes) return setError(`The batch must be no larger than ${mib(limits.max_batch_bytes)} MiB in total.`);
    setTransfer([]); setUploadState('ready'); setFiles(next); requestKey.current = draft?.manifest === manifest(next) ? draft.request_key : crypto.randomUUID(); setError('');
  };
  async function createSource(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try { const result = await api.post<Source>('/api/ingestion/sources/', { namespace, name: sourceName, currency, analytics_profile: profile }); setSourceId(result.id); setCreating(false); sources.refresh(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function upload() {
    if (!sourceId || !files.length) return setError('Select a source and at least one CSV file.');
    setBusy(true); setError(''); setUploadState('uploading'); setTransfer(files.map(file => ({ loaded: 0, total: file.size, percent: 0 })));
    const form = new FormData(); form.set('source_id', sourceId); form.set('request_key', requestKey.current); files.forEach(file => form.append('files', file));
    try {
      const intent = { request_key: requestKey.current, manifest: manifest(files) };
      setDraft(intent); try { localStorage.setItem(draftKey, JSON.stringify(intent)); } catch { /* Optional recovery metadata only. */ }
      const batch = await api.upload<Batch>('/api/ingestion/batches/', form, setTransfer);
      const saved = { ...intent, batch_id: batch.id };
      setDraft(saved); try { localStorage.setItem(draftKey, JSON.stringify(saved)); } catch { /* Existing upload history remains available. */ }
      navigate(`/sources/${batch.source_id}/files?batch=${batch.id}`);
    }
    catch (e) { setUploadState('failed'); setError((e as Error).message); } finally { setBusy(false); }
  }
  return <><Link className="back-link" to="/uploads"><ArrowLeft size={15} />All uploads</Link><PageHeader eyebrow="START SOMETHING INSIGHTFUL" title="Connect your store’s data" description="A few files today. A better understanding of your customers tomorrow." /><ConnectionRequired><div className="upload-grid upload-layout"><div><section className="panel"><div className="numbered-heading"><span>01</span><div><h2>Choose your data source</h2><p>Files from the same source can share customer, product and order keys.</p></div></div><ErrorNotice error={sources.error} retry={sources.refresh} /><div className="source-picker"><label className="field">Source<select disabled={busy} value={sourceId} onChange={event => { setSourceId(event.target.value); requestKey.current = crypto.randomUUID(); }}><option value="">Select a source</option>{sources.data?.sources.map(item => <option key={item.id} value={item.id}>{item.name} · {item.currency || 'currency not declared'}</option>)}</select></label><button className="button" disabled={busy} onClick={() => setCreating(!creating)}><Plus size={16} />New source</button></div>{creating && <form className="source-form" onSubmit={createSource}><div className="form-grid"><label className="field">Source name<input required value={sourceName} onChange={e => setSourceName(e.target.value)} placeholder="My store exports" /></label><label className="field">Namespace<input required pattern="[a-z][a-z0-9_]{0,39}" value={namespace} onChange={e => setNamespace(e.target.value)} placeholder="myshop" /><small>A stable lowercase identifier, e.g. myshop. Demo names are reserved.</small></label><label className="field">Data profile<select value={profile} onChange={e => setProfile(e.target.value)}>{['generic', 'retail', 'transactions', 'churn', 'events', 'messages', 'coupons'].map(value => <option key={value} value={value}>{label(value)}</option>)}</select></label><label className="field">Source currency<input value={currency} onChange={e => setCurrency(e.target.value.toUpperCase())} placeholder="GBP, USD, PKR…" maxLength={3} pattern="[A-Z]{3}" required /><small>Required: revenue, KPIs and CLV need it. It can’t be changed later. No conversion is applied to your data.</small></label></div><button className="button primary" disabled={busy}>Save source</button></form>}<ErrorNotice error={error} />{draft && <Notice>A previous upload attempt is recorded for this source. <button type="button" className="text-button" disabled={busy} onClick={() => void resumeUpload()}>Resume previous upload</button></Notice>}{!sourceId && !creating && <p className="small muted">Select an existing source or save a new source to add CSV files.</p>}</section>{sourceId && !creating && <section className="panel"><div className="numbered-heading"><span>02</span><div><h2>Add your CSV files</h2><p>Upload related files together. Their column names can be different.</p></div></div><input ref={input} className="sr-only" type="file" accept=".csv,text/csv" multiple aria-label="Choose CSV files" onChange={event => { addFiles(Array.from(event.target.files || [])); event.target.value = ''; }} /><button className={`dropzone source-dropzone ${dragging ? 'dragging' : ''}`} onClick={() => input.current?.click()} onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={event => { event.preventDefault(); setDragging(false); addFiles(Array.from(event.dataTransfer.files)); }} disabled={busy}><span className="upload-cloud"><FileSpreadsheet size={30} /></span><strong>Choose CSV files or drag &amp; drop them here</strong><span className="browse-file-button">Browse files</span><small>UTF-8 CSV · {mib(limits.max_file_bytes)} MiB per file · up to {limits.max_files} files · {mib(limits.max_batch_bytes)} MiB total · {number(limits.max_rows_per_file)} rows per file</small></button>{files.length > 0 && <div className="upload-file-queue">{files.map((file, index) => { const progress = transfer[index]; const active = uploadState === 'uploading'; const done = progress?.percent === 100; return <div className={`upload-file-row ${uploadState === 'failed' ? 'failed' : ''}`} key={`${file.name}-${index}`}><div className="upload-file-row-top"><span className="csv-file-icon"><FileSpreadsheet size={23} /><small>CSV</small></span><div className="upload-file-info"><b title={file.name}>{file.name}</b><small>{number(file.size / 1024, 1)} KiB <span>·</span> {active ? <><LoaderCircle size={11} className="spin" />{done ? 'Sent · confirming upload…' : progress?.loaded ? 'Uploading…' : 'Waiting to upload…'}</> : uploadState === 'failed' ? 'Upload failed · retry available' : 'Ready to upload'}</small></div><button className="icon-button" aria-label={`Remove ${file.name}`} disabled={busy} onClick={() => { setFiles(files.filter((_, i) => i !== index)); setTransfer([]); setUploadState('ready'); requestKey.current = crypto.randomUUID(); }}>×</button></div>{(active || uploadState === 'failed') && <div className="upload-file-progress"><div className="upload-transfer-track" role="progressbar" aria-label={`Upload progress for ${file.name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress?.percent || 0}><span style={{ width: `${progress?.percent || 0}%` }} /></div><small>{progress?.percent || 0}%</small></div>}</div>; })}</div>}<div className="upload-submit"><span><ShieldCheck size={15} />Private, store-scoped uploads</span><button className="button primary" onClick={upload} disabled={busy || !files.length || !sourceId}>{busy ? <LoaderCircle className="spin" size={17} /> : <CloudUpload size={17} />}{busy ? 'Uploading your files…' : uploadState === 'failed' ? 'Retry upload' : 'Upload files'}<ArrowRight size={16} /></button></div></section>}</div><aside className="upload-guidance"><DataIllustration /><h3>A guided path to better data.</h3><ol><li><b>Detect & map</b><span>We identify what each column means.</span></li><li><b>You’re in control</b><span>Approve fields and confirm relationships.</span></li><li><b>Clean & validate</b><span>Protect identifiers and actual business amounts.</span></li><li><b>Save & discover</b><span>Explore customers, metrics and audiences.</span></li></ol><p><ShieldCheck size={16} />Nothing is saved as business data before your approval and successful validation.</p></aside></div></ConnectionRequired></>;
}

export function UploadedFileCards({ batch, onDownload }: { batch: Batch; onDownload: (id: string, name: string) => void }) {
  const [search, setSearch] = useState(''); const [status, setStatus] = useState('all');
  const files = batch.files.filter(file => file.name.toLowerCase().includes(search.toLowerCase()) && (status === 'all' || file.status === status));
  return <section className="uploaded-files-view"><div className="file-browser-toolbar"><label className="search-field"><Search size={16} /><input aria-label="Search uploaded files" placeholder="Search files…" value={search} onChange={event => setSearch(event.target.value)} /></label><label className="file-status-filter"><span className="sr-only">Filter uploaded files by status</span><select aria-label="Filter uploaded files by status" value={status} onChange={event => setStatus(event.target.value)}><option value="all">All statuses</option>{[...new Set(batch.files.map(file => file.status))].map(value => <option key={value} value={value}>{label(value)}</option>)}</select></label><Link className="button primary" to={`/uploads/new?source=${batch.source_id}`}><Plus size={16} />Upload files</Link></div><div className="uploaded-file-grid">{files.map(file => <article className="uploaded-file-card" key={file.id}><div className="file-card-top"><Folder size={43} strokeWidth={1.5} className={`folder-icon ${file.status === 'saved' ? 'saved' : file.status === 'mapping_failed' ? 'failed' : file.status === 'mapping' ? 'processing' : 'ready'}`} /><Status value={file.status} /></div><Link className="file-card-name" title={file.name} to={`/sources/${batch.source_id}/mapping?batch=${batch.id}&file=${file.id}`}>{file.name}</Link><div className="file-card-bottom"><span>{number(file.rows)} rows<small>{date(batch.created_at)}</small></span><div className="button-row"><button className="icon-button" aria-label={`Download ${file.name}`} onClick={() => onDownload(file.id, file.name)}><Download size={15} /></button><Link className="icon-button" aria-label={`Open mapping for ${file.name}`} to={`/sources/${batch.source_id}/mapping?batch=${batch.id}&file=${file.id}`}><ArrowRight size={15} /></Link></div></div></article>)}</div>{files.length === 0 && <Empty title="No matching CSV files">Try a different name or status filter.</Empty>}<p className="small muted">Showing {files.length} of {batch.files.length} files in this upload. Use the upload selector to browse other imports.</p></section>;
}

function ActivityDrawer({ events, active, onClose }: { events: Activity[]; active?: string | null; onClose: () => void }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  return <div className="activity-drawer-backdrop" onClick={onClose}><aside className="activity-drawer" role="dialog" aria-modal="true" aria-label="Live activity" onClick={event => event.stopPropagation()}><div className="activity-drawer-heading"><div><h2>Live activity</h2><p>Real updates from your backend</p></div><button type="button" className="icon-button" aria-label="Close live activity" onClick={onClose}><X size={17} /></button></div><span className={`live-label ${active ? 'running' : ''}`}><i />{active ? 'Processing' : 'Activity history'}</span>{active && <div className="current-activity" role="status"><LoaderCircle className="spin" size={16} />{label(active)} is in progress…</div>}<ol className="activity-list">{events.map(event => <li key={event.id} className={event.level}><span className="activity-dot">{event.level === 'success' ? <Check size={10} /> : event.level === 'error' ? '!' : ''}</span><div><time dateTime={event.occurred_at}>{new Date(event.occurred_at).toLocaleTimeString()}</time><p>{event.message}</p>{event.metadata.removed_duplicate_rows > 0 && <small>{event.metadata.removed_duplicate_rows} approved duplicate rows removed</small>}</div></li>)}</ol>{!events.length && <p className="small muted">Events will appear as actions begin. Older imports may not have a complete event history.</p>}</aside></div>;
}

function ActivityTrigger({ onClick, active }: { onClick: () => void; active?: string | null }) {
  return <button type="button" className={`button activity-trigger ${active ? 'running' : ''}`} onClick={onClick}><Clock3 size={15} />Live activity<span className={`live-label ${active ? 'running' : ''}`}><i />{active ? 'Processing' : 'History'}</span></button>;
}

function fileMappingStatus(file: Batch['files'][number], stopped = false) {
  if (file.status === 'mapping') return 'Mapping…';
  if (file.status === 'mapping_failed') return stopped ? 'Stopped' : 'Paused — continues automatically';
  if (file.status === 'mapped') return file.document.llm?.error ? 'Finished · AI needs attention' : 'Done';
  if (file.status === 'reviewed') return 'Reviewed';
  if (file.status === 'saved') return 'Saved';
  return 'Waiting';
}

function MappingProgress({ batch }: { batch: Batch }) {
  const finished = (file: Batch['files'][number]) => ['mapped', 'reviewed', 'saved'].includes(file.status);
  const done = batch.files.filter(finished);
  const running = batch.files.filter(file => file.status === 'mapping');
  const failed = batch.files.filter(file => file.status === 'mapping_failed');
  const remaining = batch.files.filter(file => !finished(file) && !['mapping', 'mapping_failed'].includes(file.status));
  return <section className="panel" aria-label="File mapping progress">
    <div className="section-heading"><h2>Mapping progress</h2><Badge>{done.length} / {batch.files.length} files finished</Badge></div>
    <p role="status">{batch.activity.stopped ? STOPPED_TEXT : running.length ? `Mapping now: ${running.map(file => file.name).join(', ')}` : batch.activity.job?.waiting_for_worker ? 'Waiting for the worker to start.' : batch.activity.stalled ? 'Mapping stopped sending updates. Unfinished columns continue automatically.' : batch.activity.stage === 'mapping' && !batch.activity.can_resume ? 'Waiting for the next file update…' : 'Mapping is paused or finished. Check the activity log.'}</p>
    <p className="small muted">{done.length} completed · {running.length} processing · {remaining.length} waiting · {failed.length} failed. Completed file results appear first below.</p>
    <details><summary>View all file statuses</summary>{[...done, ...running, ...failed, ...remaining].map(file => <div className="original-file" key={file.id}><FileSpreadsheet size={18} /><b>{file.name}</b><Badge>{fileMappingStatus(file, !!batch.activity.stopped)}</Badge></div>)}</details>
  </section>;
}

const SAVED = ['saved', 'completed', 'segments_pending', 'segments_failed'];
const STOPPED_TEXT = 'Mapping stopped. Press Resume mapping to continue.';

/** One button that switches between Stop mapping and Resume mapping. */
export function MappingToggle({ batch, busy, onToggle }: { batch: Batch; busy: boolean; onToggle: (stop: boolean) => void }) {
  const job = batch.activity.job;
  const stopped = !!batch.activity.stopped;
  const jobActive = !!job && ['queued', 'running'].includes(job.status) && ['map', 'remap'].includes(job.kind);
  const running = jobActive || batch.activity.run_state === 'running';
  if (!stopped && !running) return null;
  return <button type="button" className={`button${stopped ? ' primary' : ''}`} disabled={busy} onClick={() => onToggle(!stopped)}>
    {stopped ? <><Play size={15} />Resume mapping</> : <><Square size={15} />Stop mapping</>}
  </button>;
}

type CachedBatchPage = { batch: Batch; events: Activity[]; cursor: number };
const OFFLINE_BATCH = "You're offline and this upload hasn't been loaded yet. It will load when the connection is back.";
/** Offline with a batch already shown: say nothing here (the app shows one offline banner). */
function loadError(error: unknown, hasBatch: boolean) {
  if (error instanceof NetworkError) return hasBatch ? '' : OFFLINE_BATCH;
  return (error as Error).message;
}

export function BatchPage({ view = 'overview', batchId }: { view?: 'overview' | 'files' | 'mapping' | 'preprocessing'; batchId?: string } = {}) {
  const { id: routeId } = useParams(); const id = batchId || routeId; const navigate = useNavigate(); const [batchQuery] = useSearchParams(); const { api, connected } = useConnection();
  const [resetOpen, setResetOpen] = useState(false); const [resetEpoch, setResetEpoch] = useState(0); const [reviewEpoch, setReviewEpoch] = useState(0); const [mappingRequest, setMappingRequest] = useState(false); const [retryRequest, setRetryRequest] = useState(false); const resetting = useRef(false);
  // Reopening a recently loaded batch shows it at once; refresh() then replaces it with fresh data.
  const cachedPage = recallBatchPage<CachedBatchPage>(id);
  const [batch, setBatch] = useState<Batch | null>(cachedPage?.batch ?? null); const [events, setEvents] = useState<Activity[]>(cachedPage?.events ?? []); const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [action, setAction] = useState<'preprocess' | 'save' | null>(null); const [success, setSuccess] = useState(false); const [showJobs, setShowJobs] = useState(false); const [jobOffset, setJobOffset] = useState(0); const [activityOpen, setActivityOpen] = useState(false); const [toast, setToast] = useState('');
  const sources = useResource<{ sources: Source[] }>('/api/ingestion/sources/', 0, { shared: true });
  const cursor = useRef(cachedPage?.cursor ?? 0); const latest = useRef<Batch | null>(cachedPage?.batch ?? null); const fetching = useRef(false); const mounted = useRef(true); const generation = useRef(0);
  const source = sources.data?.sources.find(item => item.id === batch?.source_id);
  const base = `/api/ingestion/batches/${id}/`;
  async function refresh() {
    if (fetching.current) return; fetching.current = true; const currentGeneration = generation.current;
    try {
      const [current, feed] = await Promise.all([api.get<Batch>(base), api.get<Row>(`${base}events/?after=${cursor.current}&limit=100`)]);
      if (!mounted.current || currentGeneration !== generation.current) return;
      latest.current = current; setBatch(current);
      if (resetting.current && current.activity.stage === 'mapping' && !current.review?.files?.length) {
        resetting.current = false; setResetEpoch(value => value + 1);
      }
      if (feed.results.length) { cursor.current = feed.next_after; setEvents(old => [...old, ...feed.results].filter((event, index, all) => all.findIndex(other => other.id === event.id) === index)); }
    } catch (e) { if (mounted.current && currentGeneration === generation.current) setError(loadError(e, !!latest.current)); }
    finally { if (currentGeneration === generation.current) fetching.current = false; }
  }
  useEffect(() => { mounted.current = true; generation.current += 1; fetching.current = false; setShowJobs(false); setJobOffset(0); setError(''); const restored = recallBatchPage<CachedBatchPage>(id); setBatch(restored?.batch ?? null); setEvents(restored?.events ?? []); setActivityOpen(false); cursor.current = restored?.cursor ?? 0; latest.current = restored?.batch ?? null; if (connected) void refresh(); return () => { mounted.current = false; generation.current += 1; }; }, [id, api, connected]);
  useEffect(() => { if (id && batch && batch.id === id) rememberBatchPage<CachedBatchPage>(id, { batch, events, cursor: cursor.current }); }, [id, batch, events]);
  useEffect(() => {
    const back = () => { setError(current => current === OFFLINE_BATCH ? '' : current); void poll(); };
    window.addEventListener(BACK_ONLINE_EVENT, back); return () => window.removeEventListener(BACK_ONLINE_EVENT, back);
  });
  useEffect(() => { if (!toast) return; const timer = setTimeout(() => setToast(''), 6000); return () => clearTimeout(timer); }, [toast]);
  /** Cheap check: fetch the small status payload; reload the full batch only when something changed. */
  async function poll() {
    if (fetching.current) return; fetching.current = true; const currentGeneration = generation.current;
    try {
      const status = await api.get<BatchStatus>(`${base}status/`);
      if (!mounted.current || currentGeneration !== generation.current) return;
      const previous = latest.current;
      const fileStates = (files: { id: string; status: string }[] = []) => files.map(file => `${file.id}:${file.status}`).join('|');
      const changed = !previous || previous.status !== status.status || previous.revision !== status.revision
        || (previous.activity?.latest_event_id ?? null) !== (status.activity?.latest_event_id ?? null)
        || fileStates(previous.files) !== fileStates(status.files);
      if (changed) { fetching.current = false; await refresh(); return; }
      if (JSON.stringify(previous.activity) !== JSON.stringify(status.activity) || JSON.stringify(previous.segmentation) !== JSON.stringify(status.segmentation)) {
        const merged = { ...previous, activity: status.activity, segmentation: status.segmentation, updated_at: status.updated_at };
        latest.current = merged; setBatch(merged);
      }
    } catch (e) { if (mounted.current && currentGeneration === generation.current) setError(loadError(e, !!latest.current)); }
    finally { if (currentGeneration === generation.current) fetching.current = false; }
  }
  const lastCheck = useRef(0);
  // Poll only while work is actually running, and never while the tab is hidden.
  useEffect(() => { if (!connected) return; const timer = setInterval(() => {
    if (document.hidden) return; const current = latest.current; const activity = current?.activity;
    const jobActive = ['queued', 'running'].includes(activity?.job?.status || '');
    const working = jobActive || busy || mappingRequest || retryRequest || activity?.run_state === 'running'
      || (!!activity?.stage && !activity?.can_resume && !activity?.stalled);
    if (working) { lastCheck.current = Date.now(); void poll(); }
  }, 2000); return () => clearInterval(timer); }, [busy, mappingRequest, retryRequest, id, api, connected]);
  // Returning to the tab/window: one silent status check, no reload and no spinner.
  useEffect(() => { if (!connected) return; const onReturn = () => {
    if (document.hidden || !latest.current || Date.now() - lastCheck.current < 5000) return;
    lastCheck.current = Date.now(); void poll();
  }; document.addEventListener('visibilitychange', onReturn); window.addEventListener('focus', onReturn);
  return () => { document.removeEventListener('visibilitychange', onReturn); window.removeEventListener('focus', onReturn); }; }, [id, api, connected]);
  function handleFailure(failure: unknown) {
    if (failure instanceof ApiError && failure.status === 409) { setToast(failure.message); setError(''); void refresh(); }
    else setError((failure as Error).message);
  }
  async function map(restart = false) {
    if (!batch) return; setMappingRequest(true); setError('');
    resetting.current = restart;
    try { const current = await api.post<Batch>(base + 'map/', { revision: batch.revision, use_llm: true, ...(restart ? { restart: true } : {}) }); latest.current = current; setBatch(current); if (restart && resetting.current) { resetting.current = false; setResetEpoch(value => value + 1); } }
    catch (e) { handleFailure(e); } finally { setMappingRequest(false); void refresh(); }
  }
  async function toggleMapping(stop: boolean) {
    if (!batch) return; setMappingRequest(true); setError('');
    try { const current = await api.post<Batch>(base + (stop ? 'stop-mapping/' : 'resume-mapping/'), {}); latest.current = current; setBatch(current); setToast(stop ? STOPPED_TEXT : 'Mapping resumed. It continues from where it stopped.'); }
    catch (e) { handleFailure(e); } finally { setMappingRequest(false); void refresh(); }
  }
  async function retryColumn(fileId: string, column: string) {
    try {
      const result = await api.post<Row>(`${base}retry-column/`, { file_id: fileId, column });
      if (!result.job) { void refresh(); return result; }
      // Queued on the server: wait for the job, then read the saved mapping.
      for (let i = 0; i < 120; i++) {
        await new Promise(resolve => setTimeout(resolve, 1500));
        const current = await api.get<Batch>(base);
        const job = current.activity?.job;
        if (job && ['queued', 'running'].includes(job.status)) continue;
        latest.current = current; setBatch(current);
        const file = current.files.find(item => item.id === fileId) as Row | undefined;
        const mapping = (file?.document?.mappings || []).find((item: Row) => item.source_column === column) || {};
        return { file_id: fileId, column, mapping, error: job?.status === 'failed' ? job.error : null };
      }
      throw new Error('AI suggestion is still running. It will appear when ready.');
    }
    catch (failure) { if (failure instanceof ApiError && failure.status === 409) { setToast(failure.message); void refresh(); } throw failure; }
  }
  async function remap(files: Row[], failedOnly = false): Promise<Batch> {
    if (!batch) throw new Error('Upload is not loaded yet.');
    const currentGeneration = generation.current;
    setRetryRequest(true); setError('');
    try {
      const current = await api.post<Batch>(base + 'remap/', { revision: batch.revision, files, ...(failedOnly ? { failed_only: true } : {}) });
      if (!mounted.current || currentGeneration !== generation.current) throw new Error('Workspace or upload changed during retry.');
      latest.current = current; setBatch(current);
      return current;
    } catch (failure) { if (failure instanceof ApiError && failure.status === 409) { setToast(failure.message); void refresh(); } throw failure; }
    finally { if (mounted.current && currentGeneration === generation.current) { setRetryRequest(false); void refresh(); } }
  }
  const [previewStale, setPreviewStale] = useState(false);
  async function checkIssues(review: Row) {
    if (!batch) return;
    const currentGeneration = generation.current;
    setBusy(true); setError('');
    try {
      const reviewed = await api.post<Batch>(base + 'review/', { revision: batch.revision, ...review });
      if (!mounted.current || currentGeneration !== generation.current) return;
      latest.current = reviewed; setBatch(reviewed);
      // Preprocessing opens on its own page and starts there automatically.
      if (view === 'mapping') { navigate(`/sources/${reviewed.source_id}/preprocessing?batch=${reviewed.id}&start=1`); return; }
      let checked: Batch;
      try { checked = await api.post<Batch>(base + 'validate/', { revision: reviewed.revision }); }
      catch (failure) { if (failure instanceof ApiError && failure.status === 422 && failure.body?.id) checked = failure.body; else throw failure; }
      if (!mounted.current || currentGeneration !== generation.current) return;
      latest.current = checked; setBatch(checked); setPreviewStale(false);
    } catch (failure) { if (mounted.current && currentGeneration === generation.current) handleFailure(failure); }
    finally { if (mounted.current && currentGeneration === generation.current) { setBusy(false); void refresh(); } }
  }
  async function saveReview(review: Row) {
    if (!batch) return;
    setBusy(true); setError('');
    try {
      const updated = await api.post<Batch>(base + 'review/', { revision: batch.revision, ...review });
      latest.current = updated; setBatch(updated); setReviewEpoch(value => value + 1); setPreviewStale(false);
    } catch (failure) { handleFailure(failure); throw failure; }
    finally { setBusy(false); void refresh(); }
  }
  function discardReview() { setReviewEpoch(value => value + 1); setPreviewStale(false); setError(''); }
  async function runPreprocessing() {
    if (!batch) return; setBusy(true); setAction('preprocess'); setError('');
    try {
      const checked = await api.post<Batch>(base + 'validate/', { revision: batch.revision });
      latest.current = checked; setBatch(checked);
      if (checked.status === 'validation_failed') setError('Preprocessing found issues. You can edit the mapping or input, then run preprocessing again.');
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 422 && failure.body?.id) { latest.current = failure.body; setBatch(failure.body); }
      handleFailure(failure);
    } finally { setBusy(false); setAction(null); void refresh(); }
  }
  // Guided flow: "Map columns" and "Continue to preprocessing" open the next
  // page with ?start=1, which starts that step once and then drops the flag.
  // The page now stays mounted across stage tabs, so a later ?start=1 must be able to start again.
  const autoStarted = useRef(false);
  const startRequested = batchQuery.get('start') === '1';
  useEffect(() => {
    if (!startRequested) { autoStarted.current = false; return; }
    if (autoStarted.current || !batch) return;
    const idle = !batch.activity?.operation_id && !['queued', 'running'].includes(batch.activity?.job?.status || '');
    if (view === 'mapping' && batch.status === 'uploaded' && idle) { autoStarted.current = true; void map(); }
    else if (view === 'preprocessing' && batch.status === 'reviewed' && idle) { autoStarted.current = true; void runPreprocessing(); }
    else return;
    const next = new URLSearchParams(batchQuery); next.delete('start'); navigate({ search: next.toString() }, { replace: true });
  }, [batch?.id, batch?.status, view, startRequested]);
  const awaitingSave = useRef(false);
  // Saving runs on the server: celebrate once the batch reports it is saved.
  useEffect(() => { if (awaitingSave.current && batch && SAVED.includes(batch.status)) { awaitingSave.current = false; setSuccess(true); } }, [batch?.status]);
  async function saveDatabase() {
    if (!batch) return; setBusy(true); setAction('save'); setError('');
    try {
      const savedBatch = await api.post<Batch>(base + 'process/', { revision: batch.revision });
      latest.current = savedBatch; setBatch(savedBatch);
      if (SAVED.includes(savedBatch.status)) setSuccess(true); else awaitingSave.current = true;
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 422 && failure.body?.id) { latest.current = failure.body; setBatch(failure.body); }
      handleFailure(failure);
    } finally { setBusy(false); setAction(null); void refresh(); }
  }
  async function continuePreprocessing() {
    if (!batch) return;
    if (batch.status === 'validated') await saveDatabase();
    else await runPreprocessing();
  }
  async function save() { await continuePreprocessing(); }
  const saved = !!batch && ['saved', 'completed', 'segments_pending', 'segments_failed'].includes(batch.status);
  const interrupted = !!batch?.activity.can_resume || !!batch?.activity.stalled;
  const activeStage = interrupted ? null : batch?.activity.stage;
  const runState = batch?.activity.run_state ?? (interrupted && batch?.activity.stage === 'mapping' ? 'interrupted' : 'finished');
  const ui = getUiState(runState, batch?.activity.counts, batch?.activity.resumable);
  const mappingOperationActive = !interrupted && (ui.runState === 'running' || (!!batch?.activity.operation_id && activeStage === 'mapping'));
  const mappingBusy = !!batch?.activity.llm_active;
  const nonMappingOperationActive = !!activeStage && activeStage !== 'mapping';
  const operationRunning = busy || nonMappingOperationActive || mappingBusy || mappingOperationActive;
  const mappingInterrupted = ui.runState === 'interrupted' && !!batch && batch.status !== 'uploaded' && !saved;
  const step = !batch ? 0 : saved ? 4 : batch.status === 'validated' ? 3 : ['reviewed', 'validation_failed'].includes(batch.status) ? 2 : batch.status === 'mapped' ? 2 : 1;
  if (view !== 'overview') {
    const preview = !previewStale && batch?.report?.preview_revision === batch?.revision ? batch?.report?.issue_preview : null;
    return <ConnectionRequired>{toast && <div className="toast" role="alert"><span>{toast}</span><button type="button" aria-label="Dismiss notification" onClick={() => setToast('')}>×</button></div>}<ErrorNotice error={error} retry={() => { setError(''); void refresh(); }} />{!batch && !error && <Loading text={view === 'mapping' ? 'Loading mapping…' : view === 'preprocessing' ? 'Loading preprocessing results…' : view === 'files' ? 'Loading uploaded files…' : 'Loading upload…'} />}{batch && <><div className={`source-stage-layout ${view === 'files' ? 'files-stage' : ''}`}><div className="batch-main">
      {view !== 'files' && <div className="activity-toolbar"><ActivityTrigger onClick={() => setActivityOpen(true)} active={activeStage} /></div>}
      {view === 'files' && batch.status === 'uploaded' && <section className="panel next-step"><div><h2>Files uploaded</h2><p>Next, match each column to your data model.</p></div><Link className="button primary" to={`/sources/${batch.source_id}/mapping?batch=${batch.id}&start=1`}>Map columns<ArrowRight size={16} /></Link></section>}
      {view === 'files' && <UploadedFileCards batch={batch} onDownload={(fileId, name) => { void api.download(`${base}files/${fileId}/`, name).catch(failure => setError(failure.message)); }} />}
      {view === 'mapping' && (() => {
        // "Show" filter: All files (default) or one file, kept in the URL as ?file=.
        const requested = batchQuery.get('file') || '';
        const selectedFile = batch.files.some(file => file.id === requested) ? requested : '';
        const shown = selectedFile ? { ...batch, files: batch.files.filter(file => file.id === selectedFile) } : batch;
        const chooseFile = (value: string) => { const next = new URLSearchParams(batchQuery); if (value) next.set('file', value); else next.delete('file'); navigate({ search: next.toString() }, { replace: true }); };
        const summary = (() => { const columns = shown.files.flatMap(file => file.document.mappings || []); const total = columns.length; const running = columns.filter((item: Row) => item.ai_outcome === 'in_progress' || item.status === 'pending').length; const failed = columns.filter((item: Row) => item.ai_outcome === 'request_failed').length; const completed = columns.filter((item: Row) => item.ai_outcome === 'mapped' || item.ai_outcome === 'unsupported_schema' || item.target_column || ['exact', 'alias'].includes(item.method)).length; const other = Math.max(0, total - running - failed - completed); return <div className="mapping-summary-metrics"><div className="mapping-metric-card running"><span>Running</span><b>{running}</b><i>↻</i></div><div className="mapping-metric-card completed"><span>Completed</span><b>{completed}</b><i>✓</i></div><div className="mapping-metric-card failed"><span>Failed</span><b>{failed}</b><i>×</i></div><div className="mapping-metric-card other"><span>No column match</span><b>{other}</b><i>▤</i></div></div>; })();
        return <>
        {batch.status === 'uploaded' && summary}
        {batch.activity.llm_active && <section className="mapping-live-banner" role="status"><LoaderCircle className="spin" size={22} /><div><b>Gemini is mapping columns now</b><p>{batch.activity.active_ai_columns?.filter(item => !selectedFile || item.file_id === selectedFile).map(item => `${item.file_name}: ${item.columns.join(', ')}`).join(' · ') || 'AI requests are in progress. Your review edits stay available.'}</p></div></section>}
        {!saved && ['mapping', 'mapping_failed'].includes(batch.status) && <MappingProgress batch={shown} />}
        {!saved && !operationRunning && batch.status === 'uploaded' && <section className="panel"><p>Mapping hasn’t started for these files.</p><button className="button primary" onClick={() => void map()}>Start mapping</button></section>}
        {batch.status !== 'uploaded' && <ReviewForm key={`${batch.id}-${resetEpoch}-${reviewEpoch}`} batch={batch} selectedFileId={selectedFile || undefined} onSelectFile={chooseFile} source={source} busy={busy || nonMappingOperationActive || saved} uiState={ui} onSubmit={review => void checkIssues(review)} onSaveReview={saveReview} onDiscardReview={discardReview} onDirty={() => setPreviewStale(true)} onReset={saved ? undefined : () => setResetOpen(true)} onRemap={remap} onRetryColumn={saved ? undefined : retryColumn} onToggleMapping={saved ? undefined : stop => void toggleMapping(stop)} summary={summary} />}
        {saved && <Notice>This import is saved. Mapping is read-only.</Notice>}
      </>; })()}
      {view === 'preprocessing' && <>
        {<PreprocessingRun batch={batch} events={events} busy={busy} action={action} onRun={() => void runPreprocessing()} onSave={() => void saveDatabase()} savedPanel={saved ? <aside className="panel prep-rail"><h2>Saved to database</h2><ul className="prep-steps">{Object.entries(batch.report.counts || {}).map(([table, count]) => <li key={table} className="pass"><span className="prep-step-icon" aria-label="Saved"><Check size={14} /></span><div><b>{label(table)}</b><small>{number(count)} new records saved</small></div></li>)}<li className="pass"><span className="prep-step-icon" aria-label="Locked"><Check size={14} /></span><div><b>Mapping locked</b><small>This import is complete; predictions run only when you choose.</small></div></li></ul><div className="button-row prep-rail-actions"><Link className="button" to="/customers">View customers</Link><Link className="button primary" to="/audiences">Prepare audiences<ArrowRight size={16} /></Link></div></aside> : undefined} editHref={`/sources/${batch.source_id}/mapping?batch=${batch.id}`} />}
      </>}
    </div></div>{view !== 'files' && activityOpen && <ActivityDrawer events={events} active={activeStage} onClose={() => setActivityOpen(false)} />}</>}{resetOpen && <Modal title="Reset mapping and start again?" onClose={() => setResetOpen(false)}><p>This clears mapping suggestions, review choices and progress, then maps the existing uploaded CSVs again.</p><p>This also discards completed mappings.</p><div className="button-row"><button className="button" onClick={() => setResetOpen(false)}>Cancel</button><button className="button primary" onClick={() => { setResetOpen(false); void map(true); }}>Reset &amp; start mapping again</button></div></Modal>}{success && batch && <SuccessDialog pending={false} onClose={() => setSuccess(false)} />}</ConnectionRequired>;
  }
  return <><Link className="back-link" to="/uploads"><ArrowLeft size={15} />All uploads</Link><PageHeader eyebrow="YOUR DATA JOURNEY" title={saved ? 'Your data is connected.' : 'From files to a clearer picture.'} description={batch ? `Import ${batch.id.slice(0, 8)} · ${source?.name || 'Your source'} · ${date(batch.created_at, true)}` : 'Loading your upload…'}>{batch && <div className="button-row"><Status value={batch.status} /><ActivityTrigger onClick={() => setActivityOpen(true)} active={activeStage} /></div>}</PageHeader><ConnectionRequired>{toast && <div className="toast" role="alert"><span>{toast}</span><button type="button" aria-label="Dismiss notification" onClick={() => setToast('')}>×</button></div>}<div className="pipeline-steps">{['Upload', 'Detect & map', 'Review', 'Preprocess & save'].map((title, index) => <div key={title} className={index < step ? 'done' : index === step ? 'current' : ''}><span>{index < step ? <Check size={14} /> : index + 1}</span><b>{title}</b></div>)}</div><ErrorNotice error={error} retry={() => { setError(''); void refresh(); }} />{!batch && !error && <Loading text="Loading upload…" />}<div className="batch-grid"><div className="batch-main">{batch && !saved && ['mapping', 'mapping_failed'].includes(batch.status) && <MappingProgress batch={batch} />}{batch && !saved && (batch.status === 'uploaded' || operationRunning || mappingInterrupted) && <section className={`panel${ui.pulse === 'amber' ? ' mapping-resume-panel' : ''}`} aria-label="Mapping controls"><h2>{batch.activity.stopped ? 'Mapping stopped' : operationRunning ? 'Mapping controls' : mappingInterrupted ? 'Mapping interrupted' : batch.status === 'uploaded' ? 'Ready to map your files' : 'Review your mapping'}</h2><p>{batch.activity.stopped ? STOPPED_TEXT : mappingInterrupted ? 'The previous run stopped responding. Unfinished columns continue automatically, or reset to map every field again.' : operationRunning ? batch.activity.job?.waiting_for_worker ? 'Waiting for the worker to start.' : 'Running on the server. You can leave this page; it keeps going.' : 'Mapping starts only when you choose an action below.'}</p><div className="button-row"><MappingToggle batch={batch} busy={mappingRequest} onToggle={stop => void toggleMapping(stop)} />{!operationRunning && batch.status === 'uploaded' && <button className="button primary" onClick={() => void map()}>Start mapping<ArrowRight size={16} /></button>}</div></section>}{batch && !saved && batch.status !== 'uploaded' && <ReviewForm key={`${batch.id}-${resetEpoch}-${reviewEpoch}`} batch={batch} source={source} busy={busy || nonMappingOperationActive || saved} uiState={ui} onSubmit={review => void checkIssues(review)} onSaveReview={saveReview} onDiscardReview={discardReview} onDirty={() => setPreviewStale(true)} onReset={saved ? undefined : () => setResetOpen(true)} onRemap={remap} onRetryColumn={saved ? undefined : retryColumn} onToggleMapping={saved ? undefined : stop => void toggleMapping(stop)} />}{batch && !saved && batch.report?.issue_preview && batch.report.preview_revision === batch.revision && !previewStale && <section className="panel" aria-label="Data issue preview"><h2>Data check results</h2><p>No preprocessing or database import has run yet. Review these counts before continuing.</p><div className="record-counts">{[['Blank cells', 'missing_cells'], ['Whitespace formatting', 'whitespace_cells'], ['Repeated selected rows', 'duplicate_rows'], ['Duplicates to remove', 'duplicate_rows_to_remove']].map(([title, key]) => <div key={key}><strong>{number(batch.report.issue_preview.totals[key])}</strong><span>{title}</span></div>)}</div>{batch.report.issue_preview.files.map((file: Row) => <details key={file.file_id}><summary>{file.name}{file.skipped ? ' — skipped' : ` · ${number(file.rows)} rows checked`}</summary>{!file.skipped && <><p>Blank cells: {number(file.missing_cells)} · Whitespace: {number(file.whitespace_cells)} · Repeated rows: {number(file.duplicate_rows)} ({file.deduplication_enabled ? 'removal enabled' : 'preserved'})</p><div className="table-scroll"><table><thead><tr><th>Selected column</th><th>Blank cells</th><th>Whitespace formatting</th></tr></thead><tbody>{Object.entries(file.columns as Record<string, Row>).map(([name, counts]) => <tr key={name}><td>{name}</td><td>{number(counts.missing_cells)}</td><td>{number(counts.whitespace_cells)}</td></tr>)}</tbody></table></div></>}</details>)}{batch.report.issue_preview.notes.map((note: string) => <p className="small muted" key={note}>{note}</p>)}<button className="button primary" disabled={operationRunning} onClick={() => void runPreprocessing()}><CircleCheck size={17} />Run preprocessing</button></section>}{batch?.status === 'validated' && !saved && <div className="panel resume-save"><CircleCheck size={21} /><div><b>The current review passed validation.</b><p>You can safely resume saving without skipping preprocessing.</p></div><button className="button primary" disabled={busy} onClick={() => void saveDatabase()}>Save to database</button></div>}{batch?.report?.errors && <section className="panel validation-report"><h2>Let’s resolve these records</h2><p className="muted">No business data was saved by the failed validation.</p><dl>{Object.entries(batch.report.errors).map(([key, value]) => <div key={key}><dt>{label(key)}</dt><dd>{display(value)}</dd></div>)}</dl></section>}{saved && batch && <><section className="panel saved-summary"><span className="success-small"><Check size={23} /></span><h2>Data saved to your store</h2><p>Your original business values stay separate from model preparation.</p><div className="record-counts">{Object.entries(batch.report.counts || {}).map(([table, count]) => <div key={table}><strong>{number(count)}</strong><span>{label(table)}</span></div>)}</div><div className="button-row"><Link className="button primary" to="/customers">View customers<ArrowRight size={16} /></Link><Link className="button" to="/">Open dashboard</Link></div></section><section className="panel"><h2>Next: prepare audiences</h2><p>Predictions run when you choose. Your saved data is ready.</p><Link className="button primary" to="/audiences">Prepare audiences<ArrowRight size={16} /></Link></section></>}{batch && batch.report?.warnings?.length > 0 && <section className="notice warning"><div><b>Import notes</b>{batch.report.warnings.map((warning: string) => <p key={warning}>{warning}</p>)}</div></section>}{batch && <section className="panel"><div className="section-heading"><h2>Original files</h2><Badge>{batch.files.length} files</Badge></div>{batch.files.map(file => <div className="original-file" key={file.id}><FileSpreadsheet size={19} /><span><b>{file.name}</b><small>{number(file.rows)} rows · {label(file.status)}</small></span><button className="icon-button" aria-label={`Download ${file.name}`} onClick={() => api.download(`${base}files/${file.id}/`, file.name).catch(e => setError(e.message))}><Download size={17} /></button></div>)}</section>}</div></div>{activityOpen && <ActivityDrawer events={events} active={activeStage} onClose={() => setActivityOpen(false)} />}</ConnectionRequired>{success && batch && <SuccessDialog pending={false} onClose={() => setSuccess(false)} />}{resetOpen && <Modal title="Reset mapping and start again?" onClose={() => setResetOpen(false)}><p>This clears this upload’s mapping suggestions, checkpoints, approvals, relationships, calculations and validation report. Existing private CSV files are reused; you do not need to upload them again.</p><p>All fields will be detected again and require fresh approval. Previous activity history is kept.</p><p>This also discards completed mappings.</p><div className="button-row"><button className="button" onClick={() => setResetOpen(false)}>Cancel</button><button className="button primary" onClick={() => { setResetOpen(false); void map(true); }}>Reset &amp; start mapping again</button></div></Modal>}</>;
}
