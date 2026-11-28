import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Check, CircleCheck, Clock3, CloudUpload, Download, FileSpreadsheet, LoaderCircle, Plus, RefreshCw, RotateCcw, ShieldCheck, Trash2 } from 'lucide-react';
import { useConnection } from '../connection';
import { useResource } from '../hooks';
import { ApiError } from '../api';
import { date, display, label, number } from '../format';
import { Badge, ConnectionRequired, Empty, ErrorNotice, Loading, Modal, Notice, PageHeader, Pagination, Status, SuccessDialog } from '../components/ui';
import { DataIllustration } from '../components/illustrations';
import { ReviewForm } from './Review';
import type { Activity, Batch, Page, Row, Source } from '../types';

export function Uploads() {
  const [offset, setOffset] = useState(0); const batches = useResource<Page>(`/api/ingestion/batches/?limit=10&offset=${offset}`);
  return <><PageHeader eyebrow="YOUR DATA FOUNDATION" title="Bring your data together." description="One place for your files, mapping decisions, and import history."><Link className="button primary" to="/uploads/new"><Plus size={17} />New upload</Link></PageHeader><ConnectionRequired><section className="upload-intro panel"><div><Badge tone="blue">A CONNECTED CUSTOMER VIEW</Badge><h2>Different files.<br />One complete picture.</h2><p>Upload CSVs, confirm their meaning, and let the pipeline take care of the rest.</p><Link className="text-button" to="/uploads/new">Connect your next source<ArrowRight size={16} /></Link></div><DataIllustration /></section><section className="panel"><div className="section-heading"><div><h2>Upload history</h2><p>Resume a review or check a previous import</p></div><button className="icon-button" aria-label="Refresh upload history" onClick={batches.refresh}><RefreshCw size={17} /></button></div><ErrorNotice error={batches.error} retry={batches.refresh} />{batches.loading && !batches.data ? <Loading /> : batches.data?.results.length ? <><div className="table-scroll"><table><thead><tr><th>Import</th><th>Uploaded</th><th>Status</th><th>Revision</th><th /></tr></thead><tbody>{batches.data.results.map(batch => <tr key={batch.id}><td><Link className="customer-link" to={`/uploads/${batch.id}`}><span className="file-icon"><FileSpreadsheet size={18} /></span><b>Import {batch.id.slice(0, 8)}</b></Link></td><td>{date(batch.created_at, true)}</td><td><Status value={batch.status} /></td><td>{batch.revision}</td><td><Link className="text-button" to={`/uploads/${batch.id}`}>Open<ArrowRight size={14} /></Link></td></tr>)}</tbody></table></div><Pagination count={batches.data.count} offset={offset} limit={10} onChange={setOffset} /></> : <Empty title="Your first import is a fresh start" action={<Link className="button primary" to="/uploads/new">Upload CSV files<ArrowRight size={16} /></Link>}>Add customer, product, order or activity files. Your originals stay private.</Empty>}</section></ConnectionRequired></>;
}

export function NewUpload() {
  const { api } = useConnection(); const sources = useResource<{ sources: Source[]; upload_limits?: { max_files: number; max_batch_bytes: number; max_file_bytes: number; max_rows_per_file: number } }>('/api/ingestion/sources/'); const navigate = useNavigate();
  const limits = sources.data?.upload_limits || { max_files: 50, max_batch_bytes: 100 * 1024 * 1024, max_file_bytes: 5 * 1024 * 1024, max_rows_per_file: 10000 };
  const mib = (bytes: number) => bytes / (1024 * 1024);
  const [sourceId, setSourceId] = useState(''); const [creating, setCreating] = useState(false); const [sourceName, setSourceName] = useState(''); const [namespace, setNamespace] = useState(''); const [currency, setCurrency] = useState(''); const [profile, setProfile] = useState('generic');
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
    setFiles(next); requestKey.current = draft?.manifest === manifest(next) ? draft.request_key : crypto.randomUUID(); setError('');
  };
  async function createSource(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try { const result = await api.post<Source>('/api/ingestion/sources/', { namespace, name: sourceName, currency: currency || null, analytics_profile: profile }); setSourceId(result.id); setCreating(false); sources.refresh(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function upload() {
    if (!sourceId || !files.length) return setError('Select a source and at least one CSV file.');
    setBusy(true); setError('');
    const form = new FormData(); form.set('source_id', sourceId); form.set('request_key', requestKey.current); files.forEach(file => form.append('files', file));
    try {
      const intent = { request_key: requestKey.current, manifest: manifest(files) };
      setDraft(intent); try { localStorage.setItem(draftKey, JSON.stringify(intent)); } catch { /* Optional recovery metadata only. */ }
      const batch = await api.post<Batch>('/api/ingestion/batches/', form);
      const saved = { ...intent, batch_id: batch.id };
      setDraft(saved); try { localStorage.setItem(draftKey, JSON.stringify(saved)); } catch { /* Existing upload history remains available. */ }
      navigate(`/uploads/${batch.id}`);
    }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <><Link className="back-link" to="/uploads"><ArrowLeft size={15} />All uploads</Link><PageHeader eyebrow="START SOMETHING INSIGHTFUL" title="Connect your store’s data" description="A few files today. A better understanding of your customers tomorrow." /><ConnectionRequired><div className="upload-grid"><div><section className="panel"><div className="numbered-heading"><span>01</span><div><h2>Choose your data source</h2><p>Files from the same source can share customer, product and order keys.</p></div></div><ErrorNotice error={sources.error} retry={sources.refresh} /><div className="source-picker"><label className="field">Source<select value={sourceId} onChange={event => { setSourceId(event.target.value); requestKey.current = crypto.randomUUID(); }}><option value="">Select a source</option>{sources.data?.sources.map(item => <option key={item.id} value={item.id}>{item.name} · {item.currency || 'currency not declared'}</option>)}</select></label><button className="button" onClick={() => setCreating(!creating)}><Plus size={16} />New source</button></div>{creating && <form className="source-form" onSubmit={createSource}><div className="form-grid"><label className="field">Source name<input required value={sourceName} onChange={e => setSourceName(e.target.value)} placeholder="My store exports" /></label><label className="field">Namespace<input required pattern="[a-z][a-z0-9_]{0,39}" value={namespace} onChange={e => setNamespace(e.target.value)} placeholder="myshop" /><small>A stable lowercase identifier, e.g. myshop. Demo names are reserved.</small></label><label className="field">Data profile<select value={profile} onChange={e => setProfile(e.target.value)}>{['generic', 'retail', 'transactions', 'churn', 'events', 'messages', 'coupons'].map(value => <option key={value} value={value}>{label(value)}</option>)}</select></label><label className="field">Source currency<input value={currency} onChange={e => setCurrency(e.target.value.toUpperCase())} placeholder="GBP, USD, EUR…" maxLength={3} pattern="[A-Z]{3}" required={['retail', 'transactions'].includes(profile)} /><small>Declare the source’s actual currency. No conversion is performed.</small></label></div><button className="button primary" disabled={busy}>Save source</button></form>}<ErrorNotice error={error} />{draft && <Notice>A previous upload attempt is recorded for this source. <button type="button" className="text-button" disabled={busy} onClick={() => void resumeUpload()}>Resume previous upload</button></Notice>}{!sourceId && !creating && <p className="small muted">Select an existing source or save a new source to add CSV files.</p>}</section>{sourceId && !creating && <section className="panel"><div className="numbered-heading"><span>02</span><div><h2>Add your CSV files</h2><p>Upload related files together. Their column names can be different.</p></div></div><input ref={input} className="sr-only" type="file" accept=".csv,text/csv" multiple aria-label="Choose CSV files" onChange={event => { addFiles(Array.from(event.target.files || [])); event.target.value = ''; }} /><button className={`dropzone ${dragging ? 'dragging' : ''}`} onClick={() => input.current?.click()} onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={event => { event.preventDefault(); setDragging(false); addFiles(Array.from(event.dataTransfer.files)); }} disabled={busy}><span className="upload-cloud"><CloudUpload size={32} /></span><strong>Drop your files here, or <span>browse files</span></strong><small>UTF-8 CSV · {mib(limits.max_file_bytes)} MiB per file · up to {limits.max_files} files · {mib(limits.max_batch_bytes)} MiB total · {number(limits.max_rows_per_file)} rows per file</small></button>{files.length > 0 && <div className="selected-files">{files.map((file, index) => <div key={`${file.name}-${index}`}><span className="file-icon"><FileSpreadsheet size={19} /></span><span><b>{file.name}</b><small>{number(file.size / 1024, 1)} KiB</small></span><button className="icon-button" aria-label={`Remove ${file.name}`} disabled={busy} onClick={() => { setFiles(files.filter((_, i) => i !== index)); requestKey.current = crypto.randomUUID(); }}><Trash2 size={16} /></button></div>)}</div>}<div className="upload-submit"><span><ShieldCheck size={15} />Private, store-scoped uploads</span><button className="button primary" onClick={upload} disabled={busy || !files.length || !sourceId}>{busy ? <LoaderCircle className="spin" size={17} /> : <CloudUpload size={17} />}{busy ? 'Uploading your files…' : 'Upload files'}<ArrowRight size={16} /></button></div></section>}</div><aside className="upload-guidance"><DataIllustration /><h3>A guided path to better data.</h3><ol><li><b>Detect & map</b><span>We identify what each column means.</span></li><li><b>You’re in control</b><span>Approve fields and confirm relationships.</span></li><li><b>Clean & validate</b><span>Protect identifiers and actual business amounts.</span></li><li><b>Save & discover</b><span>Explore customers, metrics and audiences.</span></li></ol><p><ShieldCheck size={16} />Nothing is saved as business data before your approval and successful validation.</p></aside></div></ConnectionRequired></>;
}

function ActivityFeed({ events, active }: { events: Activity[]; active?: string | null }) {
  return <section className="panel activity-panel"><div className="section-heading"><div><h2>Live activity</h2><p>Real updates from your backend</p></div><span className={`live-label ${active ? 'running' : ''}`}><i />{active ? 'Processing' : 'Activity history'}</span></div>{active && <div className="current-activity" role="status"><LoaderCircle className="spin" size={16} />{label(active)} is in progress…</div>}<ol className="activity-list">{events.map(event => <li key={event.id} className={event.level}><span className="activity-dot">{event.level === 'success' ? <Check size={10} /> : event.level === 'error' ? '!' : ''}</span><div><time dateTime={event.occurred_at}>{new Date(event.occurred_at).toLocaleTimeString()}</time><p>{event.message}</p>{event.metadata.removed_duplicate_rows > 0 && <small>{event.metadata.removed_duplicate_rows} approved duplicate rows removed</small>}</div></li>)}</ol>{!events.length && <p className="small muted">Events will appear as actions begin. Older imports may not have a complete event history.</p>}</section>;
}

function MappingProgress({ batch }: { batch: Batch }) {
  const done = batch.files.filter(file => file.status === 'mapped');
  const running = batch.files.filter(file => file.status === 'mapping');
  const failed = batch.files.filter(file => file.status === 'mapping_failed');
  const waiting = batch.files.filter(file => !['mapped', 'mapping', 'mapping_failed'].includes(file.status));
  return <section className="panel" aria-label="File mapping progress">
    <div className="section-heading"><h2>Mapping progress</h2><Badge>{done.length} / {batch.files.length} files finished</Badge></div>
    <p role="status">{running.length ? `Mapping now: ${running.map(file => file.name).join(', ')}` : batch.activity.stage === 'mapping' && !batch.activity.can_resume ? 'Waiting for the next file update…' : 'Mapping is paused or finished. Check the activity log.'}</p>
    <p className="small muted">{done.length} completed · {running.length} processing · {waiting.length} waiting · {failed.length} failed. Completed file results appear first below.</p>
    <details><summary>View all file statuses</summary>{[...done, ...running, ...failed, ...waiting].map(file => <div className="original-file" key={file.id}><FileSpreadsheet size={18} /><b>{file.name}</b><Badge>{file.status === 'mapping' ? 'Mapping…' : file.status === 'mapping_failed' ? 'Paused — resume required' : file.status === 'mapped' ? file.document.llm?.error ? 'Finished · AI needs attention' : 'Done' : 'Waiting'}</Badge></div>)}</details>
  </section>;
}

export function BatchPage() {
  const { id } = useParams(); const { api, connected } = useConnection();
  const [resetOpen, setResetOpen] = useState(false); const [resetEpoch, setResetEpoch] = useState(0); const resetting = useRef(false);
  const [batch, setBatch] = useState<Batch | null>(null); const [events, setEvents] = useState<Activity[]>([]); const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const [success, setSuccess] = useState(false); const [showJobs, setShowJobs] = useState(false); const [jobOffset, setJobOffset] = useState(0);
  const sources = useResource<{ sources: Source[] }>('/api/ingestion/sources/'); const jobs = useResource<Page>(showJobs ? `/api/ingestion/batches/${id}/jobs/?limit=25&offset=${jobOffset}` : null);
  const cursor = useRef(0); const latest = useRef<Batch | null>(null); const fetching = useRef(false); const mounted = useRef(true); const generation = useRef(0);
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
    } catch (e) { if (mounted.current && currentGeneration === generation.current) setError((e as Error).message); }
    finally { if (currentGeneration === generation.current) fetching.current = false; }
  }
  useEffect(() => { mounted.current = true; generation.current += 1; fetching.current = false; setShowJobs(false); setJobOffset(0); setError(''); setBatch(null); setEvents([]); cursor.current = 0; latest.current = null; if (connected) void refresh(); return () => { mounted.current = false; generation.current += 1; }; }, [id, api, connected]);
  useEffect(() => { if (!connected) return; const timer = setInterval(() => { if (busy || latest.current?.activity?.stage || latest.current?.status === 'segments_pending') void refresh(); }, 1800); return () => clearInterval(timer); }, [busy, id, api, connected]);
  async function map(restart = false) {
    if (!batch) return; setBusy(true); setError('');
    resetting.current = restart;
    try { const current = await api.post<Batch>(base + 'map/', { revision: batch.revision, use_llm: true, ...(restart ? { restart: true } : {}) }); latest.current = current; setBatch(current); if (restart && resetting.current) { resetting.current = false; setResetEpoch(value => value + 1); } }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); void refresh(); }
  }
  async function remap(files: Row[], failedOnly = false): Promise<Batch> {
    if (!batch) throw new Error('Upload is not loaded yet.');
    const currentGeneration = generation.current;
    setBusy(true); setError('');
    try {
      const current = await api.post<Batch>(base + 'remap/', { revision: batch.revision, files, ...(failedOnly ? { failed_only: true } : {}) });
      if (!mounted.current || currentGeneration !== generation.current) throw new Error('Workspace or upload changed during AI mapping retry.');
      latest.current = current; setBatch(current);
      return current;
    } finally { if (mounted.current && currentGeneration === generation.current) { setBusy(false); void refresh(); } }
  }
  async function save(review?: Row) {
    if (!batch) return; setBusy(true); setError('');
    try {
      let current = batch;
      if (review) { current = await api.post<Batch>(base + 'review/', { revision: current.revision, ...review }); latest.current = current; setBatch(current); }
      if (current.status !== 'validated') { current = await api.post<Batch>(base + 'validate/', { revision: current.revision }); latest.current = current; setBatch(current); }
      current = await api.post<Batch>(base + 'process/', { revision: current.revision }); latest.current = current; setBatch(current); setSuccess(true);
    } catch (e) {
      if (e instanceof ApiError && e.status === 422 && e.body?.id) { latest.current = e.body; setBatch(e.body); setError('Some records need attention. Review the validation report below, correct the mappings or input, and try again.'); }
      else setError((e as Error).message);
    } finally { setBusy(false); void refresh(); }
  }
  async function retry() { if (!batch) return; setBusy(true); setError(''); try { const result = await api.post<Batch>(base + 'retry-segments/', { revision: batch.revision }); latest.current = result; setBatch(result); jobs.refresh(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); void refresh(); } }
  const saved = !!batch && ['saved', 'completed', 'segments_pending', 'segments_failed'].includes(batch.status);
  const activeStage = batch?.activity.can_resume ? null : batch?.activity.stage;
  const operationRunning = busy || !!activeStage;
  const mappingInterrupted = !!batch?.activity.can_resume && batch.activity.stage === 'mapping';
  const step = !batch ? 0 : saved ? (batch.status === 'segments_pending' ? 4 : 5) : batch.status === 'validated' ? 3 : ['reviewed', 'validation_failed'].includes(batch.status) ? 2 : batch.status === 'mapped' ? 2 : 1;
  return <><Link className="back-link" to="/uploads"><ArrowLeft size={15} />All uploads</Link><PageHeader eyebrow="YOUR DATA JOURNEY" title={saved ? 'Your data is connected.' : 'From files to a clearer picture.'} description={batch ? `Import ${batch.id.slice(0, 8)} · ${source?.name || 'Your source'} · ${date(batch.created_at, true)}` : 'Loading your upload…'}>{batch && <div className="button-row"><Status value={batch.status} /></div>}</PageHeader><ConnectionRequired><div className="pipeline-steps">{['Upload', 'Detect & map', 'Review', 'Preprocess & save', 'Prepare audiences'].map((title, index) => <div key={title} className={index < step ? 'done' : index === step ? 'current' : ''}><span>{index < step ? <Check size={14} /> : index + 1}</span><b>{title}</b></div>)}</div><ErrorNotice error={error} retry={() => { setError(''); void refresh(); }} />{!batch && !error && <Loading />}<div className="batch-grid"><div className="batch-main">{batch?.activity.can_resume && !saved && ['preprocessing', 'saving'].includes(batch.activity.stage || '') && <section className="panel"><h2>Resume your pipeline</h2><p>The earlier operation was interrupted. Continue using the saved review and uploaded files.</p><button className="button primary" disabled={busy} onClick={() => void save()}>Resume preprocessing &amp; saving</button></section>}{batch && (batch.activity.stage === 'mapping' || ['mapping', 'mapping_failed'].includes(batch.status)) && <MappingProgress batch={batch} />}{batch && !saved && (batch.status !== 'mapped' || operationRunning || mappingInterrupted) && <section className="panel" aria-label="Mapping controls"><h2>{operationRunning ? 'Mapping controls' : mappingInterrupted ? 'Mapping interrupted' : batch.status === 'uploaded' ? 'Ready to map your files' : 'Review your mapping'}</h2><p>{mappingInterrupted ? 'The previous operation stopped responding. Mapping has not restarted. Resume saved progress or reset to map every field again.' : operationRunning ? 'An operation is active. Resume and reset become available when it finishes or is marked interrupted.' : 'Mapping starts only when you choose an action below.'}</p><div className="button-row">{!operationRunning && (['uploaded', 'mapping_failed', 'mapping'].includes(batch.status) || mappingInterrupted) && <button className="button primary" onClick={() => void map()}>{batch.status === 'uploaded' ? 'Start mapping' : 'Resume mapping'}<ArrowRight size={16} /></button>}</div></section>}{batch && !saved && batch.status !== 'uploaded' && <ReviewForm key={`${batch.id}-${resetEpoch}`} batch={batch} source={source} busy={operationRunning || batch.status === 'mapping'} onSubmit={review => void save(review)} onReset={() => setResetOpen(true)} resetDisabled={operationRunning} onRemap={remap} onRetryColumn={(file_id, column) => api.post(`${base}retry-column/`, { file_id, column })} />}{batch?.status === 'validated' && !saved && <div className="panel resume-save"><CircleCheck size={21} /><div><b>The current review passed validation.</b><p>You can safely resume saving without skipping preprocessing.</p></div><button className="button primary" disabled={busy} onClick={() => void save()}>Continue saving</button></div>}{batch?.report?.errors && <section className="panel validation-report"><h2>Let’s resolve these records</h2><p className="muted">No business data was saved by the failed validation.</p><dl>{Object.entries(batch.report.errors).map(([key, value]) => <div key={key}><dt>{label(key)}</dt><dd>{display(value)}</dd></div>)}</dl></section>}{saved && batch && <><section className="panel saved-summary"><span className="success-small"><Check size={23} /></span><h2>Data saved to your store</h2><p>Your original business values stay separate from model preparation.</p><div className="record-counts">{Object.entries(batch.report.counts || {}).map(([table, count]) => <div key={table}><strong>{number(count)}</strong><span>{label(table)}</span></div>)}</div><div className="button-row"><Link className="button primary" to="/customers">View customers<ArrowRight size={16} /></Link><Link className="button" to="/">Open dashboard</Link></div></section><section className="panel"><div className="section-heading"><div><h2>Audience preparation</h2><p>Prediction availability is separate from the saved import.</p></div><Link className="text-button" to="/audiences">Explore audiences<ArrowRight size={14} /></Link></div><div className="job-counts">{Object.entries(batch.segmentation).map(([status, count]) => <div key={status}><strong>{number(count)}</strong><span>{label(status)}</span></div>)}</div>{batch.status === 'segments_failed' && <Notice>Some predictions failed, but your imported data is safe. Check the job details and retry after fixing the reported issue.</Notice>}<div className="button-row"><button className="button" onClick={() => { setShowJobs(!showJobs); }}><Clock3 size={15} />{showJobs ? 'Hide' : 'View'} job details</button>{['segments_pending', 'segments_failed'].includes(batch.status) && <button className="button primary" disabled={busy} onClick={retry}><RefreshCw size={15} />Retry / resume predictions</button>}</div>{showJobs && <><ErrorNotice error={jobs.error} retry={jobs.refresh} />{jobs.loading ? <Loading /> : <div className="table-scroll"><table><thead><tr><th>Customer</th><th>Model</th><th>Status</th><th>Outcome</th></tr></thead><tbody>{jobs.data?.results.map(job => <tr key={job.id}><td><Link to={`/customers/${job.customer_id}`}>{job.customer_id.slice(0, 8)}</Link></td><td>{job.segment_key}</td><td><Status value={job.status} /></td><td>{job.result.prediction_status || job.result.detail || 'Pending'}{job.result.reasons?.map((reason: Row, i: number) => <small className="block muted" key={i}>{reason.message || reason.code}</small>)}</td></tr>)}</tbody></table>{jobs.data && <Pagination count={jobs.data.count} offset={jobOffset} limit={25} onChange={setJobOffset} />}</div>}</>}</section></>}{batch && batch.report?.warnings?.length > 0 && <section className="notice warning"><div><b>Import notes</b>{batch.report.warnings.map((warning: string) => <p key={warning}>{warning}</p>)}</div></section>}{batch && <section className="panel"><div className="section-heading"><h2>Original files</h2><Badge>{batch.files.length} files</Badge></div>{batch.files.map(file => <div className="original-file" key={file.id}><FileSpreadsheet size={19} /><span><b>{file.name}</b><small>{number(file.rows)} rows · {label(file.status)}</small></span><button className="icon-button" aria-label={`Download ${file.name}`} onClick={() => api.download(`${base}files/${file.id}/`, file.name).catch(e => setError(e.message))}><Download size={17} /></button></div>)}</section>}</div><ActivityFeed events={events} active={activeStage || (batch?.status === 'segments_pending' ? 'segmentation' : null)} /></div></ConnectionRequired>{success && batch && <SuccessDialog pending={batch.status === 'segments_pending'} onClose={() => setSuccess(false)} />}{resetOpen && <Modal title="Reset mapping and start again?" onClose={() => setResetOpen(false)}><p>This clears this upload’s mapping suggestions, checkpoints, approvals, relationships, calculations and validation report. Existing private CSV files are reused; you do not need to upload them again.</p><p>All fields will be detected again and require fresh approval. Previous activity history is kept.</p><div className="button-row"><button className="button" onClick={() => setResetOpen(false)}>Cancel</button><button className="button primary" disabled={busy} onClick={() => { setResetOpen(false); void map(true); }}>Reset &amp; start mapping again</button></div></Modal>}</>;
}
