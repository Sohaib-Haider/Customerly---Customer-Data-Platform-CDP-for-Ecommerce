import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useResource } from '../hooks';
import { PageHeader, ConnectionRequired, ErrorNotice, Loading, Empty, Pagination } from '../components/ui';
import type { Source, Batch, BatchStatus, Page } from '../types';
import { BatchPage } from './Uploads';

export function LegacyBatchRoute() {
  const { id } = useParams();
  const batch = useResource<BatchStatus>(`/api/ingestion/batches/${id}/status/`);
  if (batch.error) return <ErrorNotice error={batch.error} retry={batch.refresh} />;
  return batch.data ? <Navigate replace to={`/sources/${batch.data.source_id}/mapping?batch=${batch.data.id}`} /> : <Loading text="Opening this upload…" />;
}

const VIEWS = ['files', 'mapping', 'preprocessing'] as const;
type View = typeof VIEWS[number];

/** One route for every stage tab, so switching tabs keeps the loaded page instead of rebuilding it. */
export function SourceWorkspaceRoute() {
  const { sourceId, view } = useParams(); const { search } = useLocation();
  if (!VIEWS.includes(view as View)) return <Navigate replace to={`/sources/${sourceId}/files${search}`} />;
  return <SourceWorkspace view={view as View} />;
}

export function SourceWorkspace({ view }: { view: 'files' | 'mapping' | 'preprocessing' }) {
  const { sourceId } = useParams(); const [params] = useSearchParams(); const navigate = useNavigate();
  const [offset, setOffset] = useState(0);
  const sources = useResource<{ sources: Source[] }>('/api/ingestion/sources/', 0, { shared: true });
  const selectedSource = sourceId || sources.data?.sources[0]?.id;
  const source = sources.data?.sources.find(item => item.id === selectedSource);
  const batches = useResource<Page<Batch>>(selectedSource ? `/api/ingestion/batches/?source_id=${selectedSource}&limit=20&offset=${offset}` : null);
  const requested = params.get('batch');
  // Only the light status payload is needed here (source and creation date);
  // BatchPage owns the full batch, its polling and its live updates.
  const requestedBatch = useResource<BatchStatus>(requested ? `/api/ingestion/batches/${encodeURIComponent(requested)}/status/` : null);
  const requestedKnown = !!requested && (requestedBatch.data?.source_id === selectedSource || !!batches.data?.results.some(item => item.id === requested));
  const batchId = requestedKnown ? requested! : batches.data?.results[0]?.id;
  const heading = view === 'mapping' ? 'Mapping' : view === 'preprocessing' ? 'Preprocessing' : 'Uploaded files';
  return <><PageHeader eyebrow="SOURCES" title={heading} description="Your source, its CSV files, and each stage of the import.">{view === 'mapping' && <span id="page-actions-slot" className="header-actions-slot" />}<Link className="button primary upload-csv-button" to={`/uploads/new${selectedSource ? `?source=${selectedSource}` : ''}`}><Plus size={16} />Upload CSVs</Link><select className="source-pick" aria-label="Source" value={selectedSource || ''} onChange={event => { setOffset(0); navigate(`/sources/${event.target.value}/${view}`); }}><option value="" disabled>Select a source</option>{sources.data?.sources.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></PageHeader><ConnectionRequired><ErrorNotice error={sources.error} retry={sources.refresh} /><ErrorNotice error={batches.error} retry={batches.refresh} /><ErrorNotice error={requestedBatch.error} retry={requestedBatch.refresh} />{sources.loading && !sources.data || batches.loading && !batches.data ? <Loading text={view === 'mapping' ? 'Loading mapping…' : view === 'preprocessing' ? 'Loading preprocessing…' : 'Loading uploaded files…'} /> : source && batchId ? <BatchPage key={`${selectedSource}-${batchId}`} view={view} batchId={batchId} /> : <Empty title={source ? 'No uploaded CSVs yet' : 'Choose a source'} action={<Link className="button primary" to={`/uploads/new${selectedSource ? `?source=${selectedSource}` : ''}`}>Upload files</Link>}>Upload CSV files before mapping or preprocessing.</Empty>}{batches.data && batches.data.count > 20 && <Pagination count={batches.data.count} offset={offset} limit={20} onChange={setOffset} />}</ConnectionRequired></>;
}
