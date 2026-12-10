import { useEffect, useRef, useState } from 'react';
import { useConnection } from '../connection';
import { Link, useParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, ArrowUpRight, BarChart3, RefreshCw, Search, ShieldCheck, Sparkles, Users } from 'lucide-react';
import { useDebounced, useResource } from '../hooks';
import { query } from '../api';
import { date, money, number } from '../format';
import { Avatar, Badge, ConnectionRequired, DisabledCampaign, Empty, ErrorNotice, Loading, Modal, Notice, PageHeader, Pagination, Skeleton, Status } from '../components/ui';
import { DataIllustration } from '../components/illustrations';
import type { Audience, Page, Row, PreparationJob } from '../types';

/** The optional CLV cutoff field in Prepare audiences; hidden for now (the automatic top 20% is used). */
const SHOW_CLV_THRESHOLD = false;

export function Audiences() {
  // Poll every 2 seconds only while preparation is active.
  const [live, setLive] = useState(true);
  const audiences = useResource<{ audiences: Audience[] }>('/api/audiences/', live ? 2000 : 0);
  const jobs = useResource<{ jobs: PreparationJob[] }>('/api/audiences/jobs/', live ? 2000 : 0);
  const { api, connected, expired } = useConnection();
  const [prepareOpen, setPrepareOpen] = useState(false);
  const [threshold, setThreshold] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [prepareError, setPrepareError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState<PreparationJob[]>([]);
  const currentApi = useRef(api);
  currentApi.current = api;
  const notified = useRef('');
  useEffect(() => { setAccepted([]); setPrepareError(null); setSubmitting(false); notified.current = ''; }, [api]);
  const currentJobs = accepted.length && !accepted.every(job => jobs.data?.jobs.some(saved => saved.id === job.id))
    ? accepted : jobs.data?.jobs || accepted;
  const busy = submitting || currentJobs.some(job => ['queued', 'running'].includes(job.status));
  useEffect(() => { setLive(busy); }, [busy]);
  const finished = currentJobs.length > 0 && currentJobs.every(job => job.status === 'completed');
  useEffect(() => {
    const signature = currentJobs.map(job => job.id).join(',');
    if (finished && notified.current !== signature) {
      notified.current = signature;
      window.dispatchEvent(new Event('predictions-updated'));
    }
  }, [finished, currentJobs]);
  async function prepare() {
    setSubmitting(true); setPrepareError(null);
    try {
      const result = await api.post<{ jobs: PreparationJob[] }>('/api/audiences/prepare/', threshold === '' ? {} : { clv_threshold: threshold });
      if (currentApi.current !== api) return;
      setAccepted(result.jobs); setPrepareOpen(false); jobs.refresh(); audiences.refresh();
    } catch (error) { if (currentApi.current === api) setPrepareError((error as Error).message); }
    finally { if (currentApi.current === api) setSubmitting(false); }
  }
  const list = audiences.data?.audiences || [];
  return <><PageHeader title="Audiences">{SHOW_CLV_THRESHOLD && <button className="button" disabled={busy || !connected || expired} onClick={() => setPrepareOpen(true)}>Advanced settings</button>}<button className="button primary upload-csv-button" disabled={busy || !connected || expired} onClick={() => void prepare()}><Sparkles size={16} />{busy ? 'Preparing audiences…' : 'Prepare audiences'}</button></PageHeader><ConnectionRequired><ErrorNotice error={prepareError} /><ErrorNotice error={jobs.error} retry={jobs.refresh} />{busy && <Notice>Preparing audiences in the background. Counts update after each saved batch; you can leave this page.</Notice>}{currentJobs.filter(job => job.status === 'queued').map(job => <Notice key={job.id}>{job.segment_key === 'churn' ? 'Churn' : 'CLV'} is queued. The background worker must be running to process it.</Notice>)}<ErrorNotice error={audiences.error} retry={audiences.refresh} />
    {audiences.loading && !audiences.data ? <div className="aud-grid">{[0, 1].map(i => <article className="aud-card" key={i} aria-busy="true"><Skeleton width={46} height={46} round={23} /><Skeleton width="50%" height={20} /><Skeleton width="80%" /><Skeleton width={140} height={140} round={70} /></article>)}<span className="sr-only" role="status">Loading audiences…</span></div> : <div className="aud-grid">{list.map(audience => { const churn = audience.key === 'churn'; const share = audience.total_customers ? audience.member_count / audience.total_customers : 0; const color = churn ? '#22c55e' : '#b51fe0'; return <article className={`aud-card ${churn ? 'green' : 'purple'}`} key={audience.key}>
      <div className="aud-card-head"><i>{churn ? <ShieldCheck size={22} /> : <Sparkles size={22} />}</i><div><h2>{churn ? 'Churn risk' : 'Future high-value / CLV'}</h2><Status value={audience.state} /></div><Link className="aud-open-icon" to={`/audiences/${audience.key}`} aria-label={`Open ${churn ? 'churn risk' : 'CLV'} audience`}><ArrowUpRight size={18} /></Link></div>
      <p className="aud-desc">{audience.description}</p>
      <div className="aud-body"><div className="aud-ring"><svg viewBox="0 0 120 120" role="img" aria-label={`${number(share * 100, 1)}% of customers`}><circle cx="60" cy="60" r="50" fill="none" stroke="#eef2f7" strokeWidth="12" /><circle cx="60" cy="60" r="50" fill="none" stroke={color} strokeWidth="12" strokeLinecap="round" strokeDasharray={`${share * 314.16} 314.16`} transform="rotate(-90 60 60)" className="anim-arc" /></svg><div><strong>{`${number(share * 100, 1)}%`}</strong><small>of customers</small></div></div>
        <ul className="aud-stats"><li><span>Audience members</span><b style={{ color }}>{number(audience.member_count)}</b></li><li><span>Saved predictions</span><b>{number(audience.predicted_count)}</b></li><li><span>Store customers</span><b>{number(audience.total_customers)}</b></li></ul></div>
      {(() => { const job = currentJobs.find(item => item.segment_key === audience.key); return job && job.status !== 'completed' ? <PreparationProgress job={job} /> : null; })()}
      <div className="aud-foot"><small>Updated {date(audience.last_computed_at)}</small><Link className="aud-explore" style={{ color }} to={`/audiences/${audience.key}`}>Explore customers<ArrowRight size={16} /></Link></div>
    </article>; })}</div>}
    </ConnectionRequired>{prepareOpen && <Modal title="Prepare audiences" onClose={() => setPrepareOpen(false)}><p>Start background preparation for both audiences. Customers are processed in batches, saved predictions are reused, and counts update as batches finish. Churn uses the model’s churn label.</p><form onSubmit={event => { event.preventDefault(); void prepare(); }}><p>CLV automatically selects the top 20% of eligible customers by predicted spending.</p>{SHOW_CLV_THRESHOLD && <details><summary>Advanced settings (optional)</summary><label>Minimum predicted 90-day revenue for the CLV audience (GBP)<input type="number" min="0" step="any" value={threshold} onChange={event => setThreshold(event.target.value)} placeholder="Leave blank for automatic top 20%" /></label><p className="small muted">This shared cutoff is in GBP. Predictions from other currencies are compared using their GBP equivalent; displayed predictions stay in their source currency.</p></details>}<button className="button primary" type="submit" disabled={submitting}>{submitting ? 'Starting…' : 'Prepare audiences'}</button></form></Modal>}</>;
}

// Readable reasons for the failure codes people hit while setting up a laptop or a source.
const FAILURE_REASONS: Record<string, string> = {
  incompatible_environment: "The backend's Python or library versions don't match the trained models. Run the backend with Python 3.13.3 and the pinned requirements, then press Prepare audiences.",
  unsupported_currency: 'Set your source currency on the Sources page, then press Prepare audiences.',
  currency_rate_unavailable: 'No exchange rate is available right now (the backend needs internet access for currency conversion). Try again later.',
};
export function failureReason(code: string) { return FAILURE_REASONS[code] || `Reason: ${code}.`; }

export function PreparationProgress({ job }: { job?: PreparationJob | null }) {
  if (!job) return null;
  const percent = job.total ? Math.min(100, Math.round(job.processed / job.total * 100)) : job.status === 'completed' ? 100 : 0;
  const title = job.status === 'queued' ? (job.waiting_for_worker ? 'Waiting for the worker to start' : 'Queued')
    : job.status === 'running' ? 'Preparing…' : job.status === 'completed' ? 'Completed' : 'Failed — press Prepare audiences to resume';
  return <div className="small prep-progress" role="status" aria-live="polite" aria-label={`${job.segment_key} preparation`} style={{ marginTop: 12 }}>
    <b>{title}</b>
    <div className="prep-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><i className="anim-grow-x" style={{ width: `${percent}%` }} /></div>
    <p>{number(job.processed)} / {number(job.total)} customers · {number(job.predicted)} predicted · {number(job.unavailable)} unavailable · {number(job.reused)} reused · {number(job.member_count)} members</p>
    {job.status === 'failed' && <p>{failureReason(job.error_code)} Earlier saved batches are preserved.</p>}
    {job.stale && <p className="notice warning">New data was saved after this preparation started. Prepare audiences again to include it.</p>}
    <small>Last progress {date(job.updated_at)}</small>
  </div>;
}

export function AudienceMembers() {
  const { key = '' } = useParams(); const [search, setSearch] = useState(''); const [offset, setOffset] = useState(0); const term = useDebounced(search);
  const audience = useResource<Audience>(`/api/audiences/${key}/`, 5000);
  const members = useResource<Page>(`/api/audiences/${key}/customers/${query({ search: term, offset, limit: 20 })}`, 3000);
  const value = audience.data;
  const churn = key === 'churn'; const tone = churn ? 'green' : 'purple';
  const share = value?.total_customers ? (value.member_count / value.total_customers) * 100 : 0;
  const loadingStats = audience.loading && !value;
  const stat = (title: string, val: string, note: string, Icon: typeof Users, t: string) => <div className={`cust-stat ${t}`}><div className="cust-stat-top"><i><Icon size={20} /></i><span>{title}</span></div><div className="cust-stat-bottom" aria-busy={loadingStats || undefined}>{loadingStats ? <><span className="cust-skel value" /><span className="cust-skel note" /></> : <><strong>{val}</strong><small>{note}</small></>}</div></div>;
  return <><Link className="back-link" to="/audiences"><ArrowLeft size={15} />All audiences</Link><PageHeader title={churn ? 'Churn risk' : key === 'clv' ? 'Future high-value / CLV' : 'Audience'}>{value && <Status value={value.state} />}<DisabledCampaign /></PageHeader><ConnectionRequired><ErrorNotice error={audience.error} retry={audience.refresh} />
    <div className="cust-stats">
      {stat('Audience members', value ? number(value.member_count) : '—', value ? `${number(share, 1)}% of your customers` : '', churn ? ShieldCheck : Sparkles, tone)}
      {stat('Store customers', value ? number(value.total_customers) : '—', 'Everyone in your store', Users, 'blue')}
      {stat('Saved predictions', value ? number(value.predicted_count) : '—', value?.last_computed_at ? `Updated ${date(value.last_computed_at)}` : 'Not prepared yet', BarChart3, 'orange')}
    </div>
    {value && <>{value.preparation?.status !== 'completed' && <PreparationProgress job={value.preparation} />}{value.state === 'not_configured' && <Notice>Open All audiences and press Prepare audiences to build customer lists from saved predictions.</Notice>}{value.state === 'processing' && <Notice>Audience preparation is running. Customer lists update after each committed batch.</Notice>}</>}
    <section className="cust-directory"><div className="cust-toolbar"><div><h2>Audience members</h2></div><div className="cust-filters"><div className="cust-search"><input value={search} aria-label="Search audience members" placeholder="Search..." onChange={event => { setSearch(event.target.value); setOffset(0); }} /><Search size={16} /></div><button className="icon-button" aria-label="Refresh audience members" onClick={() => { members.refresh(); audience.refresh(); }}><RefreshCw size={16} /></button></div></div>
      <ErrorNotice error={members.error} retry={members.refresh} />
      {members.loading && !members.data ? <Loading text="Loading audience members…" /> : members.data?.results.length ? <><div className="table-scroll"><table className="cust-table"><thead><tr><th>Customer name</th><th>{churn ? 'Churn probability' : 'Predicted revenue (90 days)'}</th><th>Assigned</th><th>Prediction</th><th aria-label="Actions" /></tr></thead><tbody>{members.data.results.map((member: Row) => { const prediction = member.prediction?.result?.prediction; const name = member.email ? String(member.email).split('@')[0] : member.source_customer_id; const p = prediction ? Number(prediction.churn_probability) * 100 : 0; return <tr key={member.customer_id}>
        <td><div className="cust-person"><Avatar name={member.email || member.source_customer_id} /><div><b title={name}>{name}</b><small>{member.email || member.source_customer_id}</small></div></div></td>
        <td>{prediction ? churn ? <div className="aud-prob"><b>{number(p, 1)}%</b><span><i style={{ width: `${Math.min(100, p)}%`, background: p >= 70 ? '#ef4444' : p >= 40 ? '#f59e0b' : '#22c55e' }} /></span></div> : <b className="aud-money">{money(prediction.predicted_revenue, prediction.currency || member.source?.currency || null)}</b> : <span className="muted">Not available</span>}</td>
        <td>{date(member.assigned_at)}</td>
        <td>{member.prediction ? <Status value={member.prediction.status} /> : <Badge>No prediction</Badge>}</td>
        <td className="cust-action"><Link className="cust-view" to={`/customers/${member.customer_id}`}>View</Link></td></tr>; })}</tbody></table></div><div className="cust-pagination"><Pagination count={members.data.count} offset={offset} limit={20} onChange={setOffset} /></div></> : <Empty title={search ? 'No members match your search' : 'No saved members in this audience'} action={<Link className="button" to="/audiences">Back to audiences<ArrowRight size={16} /></Link>}>{search ? 'Try another email, phone number or source ID.' : 'Prepare audiences to build this list, or no customers met the chosen threshold.'}</Empty>}
    </section>{value?.note && <p className="aud-note">{value.note}</p>}</ConnectionRequired></>;
}
