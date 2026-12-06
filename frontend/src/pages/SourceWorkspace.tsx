import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { Plus } from 'lucide-react';
import { useResource } from '../hooks';
import { PageHeader, ConnectionRequired, ErrorNotice, Loading, Empty, Pagination } from '../components/ui';
import { date, label } from '../format';
import type { Source, Batch, Page } from '../types';
import { BatchPage } from './Uploads';

export function LegacyBatchRoute() {
  const { id } = useParams();
  const batch = useResource<Batch>(`/api/ingestion/batches/${id}/`);
  if (batch.error) return <ErrorNotice error={batch.error} retry={batch.refresh} />;
  return batch.data ? <Navigate replace to={`/sources/${batch.data.source_id}/mapping?batch=${batch.data.id}`} /> : <Loading />;
}

export function SourceWorkspace({ view }: { view: 'files' | 'mapping' | 'preprocessing' }) {
  const { sourceId } = useParams(); const [params, setParams] = useSearchParams(); const navigate = useNavigate();
  const [offset, setOffset] = useState(0);
  const sources = useResource<{ sources: Source[] }>('/api/ingestion/sources/');
  const selectedSource = sourceId || sources.data?.sources[0]?.id;
  const source = sources.data?.sources.find(item => item.id === selectedSource);
  const batches = useResource<Page<Batch>>(selectedSource ? `/api/ingestion/batches/?source_id=${selectedSource}&limit=20&offset=${offset}` : null);
  const requested = params.get('batch');
  const requestedBatch = useResource<Batch>(requested ? `/api/ingestion/batches/${encodeURIComponent(requested)}/` : null);
  const mappingActive = !!batches.data?.results?.some((batch: Batch) => ['mapping', 'mapping_failed'].includes(batch.status)) || ['mapping', 'mapping_failed'].includes(requestedBatch.data?.status || '');
  useEffect(() => {
    if (!mappingActive) return;
    const timer = setInterval(() => { batches.refresh(); requestedBatch.refresh(); }, 4000);
    return () => clearInterval(timer);
  }, [mappingActive, batches.refresh, requestedBatch.refresh]);
  useEffect(() => {
    const onFocus = () => { batches.refresh(); requestedBatch.refresh(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [batches.refresh, requestedBatch.refresh]);
  const batchId = requested && requestedBatch.data?.source_id === selectedSource ? requested : batches.data?.results[0]?.id;
  const heading = view === 'mapping' ? 'Mapping history' : view === 'preprocessing' ? 'Preprocessing' : 'Uploaded files';
  const target = (stage: string) => `/sources/${selectedSource}/${stage}${batchId ? `?batch=${batchId}` : ''}`;
  return <><PageHeader eyebrow="SOURCES" title={heading} description="Your source, its CSV files, and each stage of the import."><Link className="button" to={`/uploads/new${selectedSource ? `?source=${selectedSource}` : ''}`}><Plus size={16} />Upload CSVs</Link></PageHeader><ConnectionRequired><ErrorNotice error={sources.error} retry={sources.refresh} /><ErrorNotice error={batches.error} retry={batches.refresh} /><ErrorNotice error={requestedBatch.error} retry={requestedBatch.refresh} /><section className="panel source-workspace-controls"><label className="field">Source<select value={selectedSource || ''} onChange={event => { setOffset(0); navigate(`/sources/${event.target.value}/${view}`); }}><option value="" disabled>Select a source</option>{sources.data?.sources.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>{source && <label className="field">Upload<select value={batchId || ''} onChange={event => setParams({ batch: event.target.value })}><option value="" disabled>Select an upload</option>{requestedBatch.data?.source_id === selectedSource && !batches.data?.results.some(item => item.id === requested) && <option value={requested!}>{date(requestedBatch.data?.created_at, true)} · {requested!.slice(0, 8)}</option>}{batches.data?.results.map(batch => <option key={batch.id} value={batch.id}>{date(batch.created_at, true)} · {batch.id.slice(0, 8)} · {label(batch.status)}</option>)}</select></label>}</section>{selectedSource && <nav className="tabs source-stage-tabs" aria-label="Source stages">{[['files', 'Uploaded files'], ['mapping', 'Mapping history'], ['preprocessing', 'Preprocessing']].map(([stage, title]) => <Link className={view === stage ? 'active' : ''} key={stage} to={target(stage)}>{title}</Link>)}</nav>}{sources.loading && !sources.data || batches.loading && !batches.data ? <Loading /> : source && batchId ? <BatchPage key={`${selectedSource}-${batchId}-${view}`} view={view} batchId={batchId} /> : <Empty title={source ? 'No uploaded CSVs yet' : 'Choose a source'} action={<Link className="button primary" to={`/uploads/new${selectedSource ? `?source=${selectedSource}` : ''}`}>Upload files</Link>}>Upload CSV files before mapping or preprocessing.</Empty>}{batches.data && batches.data.count > 20 && <Pagination count={batches.data.count} offset={offset} limit={20} onChange={setOffset} />}</ConnectionRequired></>;
}
