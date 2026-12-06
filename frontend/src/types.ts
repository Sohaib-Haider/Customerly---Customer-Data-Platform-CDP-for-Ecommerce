export type RunState = 'running' | 'interrupted' | 'finished';
export type MappingCounts = { pending: number; running: number; completed: number; failed: number };
export type Row = Record<string, any>;
export type Page<T = Row> = { count: number; limit: number; offset: number; results: T[] };
export type Source = { id: string; namespace: string; name: string; currency: string | null; analytics_profile: string };
export type Mapping = { ai_outcome?: 'mapped' | 'request_failed' | 'no_schema_match' | 'needs_review' | 'not_run'; ai_error_code?: number | null; ai_message?: string; ai_attempts?: number; retry_count?: number; source_column: string; target_table: string | null; target_column: string | null; method: string; status: string; confidence: number | null; requires: string[]; explanation: string; review_note?: string };
export type MappingDocument = { mapping_progress?: { completed_columns: string[]; pending_columns: string[]; failed_columns: string[]; active_columns?: string[]; state: string }; source: { columns: string[]; row_count: number }; mappings: Mapping[]; llm: { used: boolean; error?: string | null }; summary: Row };
export type UploadFile = { id: string; name: string; rows: number; status: string; document: MappingDocument; approved_document: MappingDocument | Row };
export type BatchActivity = { run_state?: RunState; counts?: MappingCounts; resumable?: boolean; can_resume?: boolean; stalled?: boolean; operation_id: string | null; stage: string | null; started_at: string | null; llm_active?: boolean; active_ai_columns?: { file_id: string; file_name: string; columns: string[] }[]; latest_event_id?: number | null };
export type Batch = { id: string; source_id: string; status: string; revision: number; files: UploadFile[]; review: Row; report: Row; created_at: string; updated_at: string; segmentation: Record<string, number>; activity: BatchActivity };
/** GET /api/ingestion/batches/{id}/status/ — the polling payload, without mapping documents. */
export type BatchStatus = { id: string; source_id: string; status: string; revision: number; created_at: string; updated_at: string; segmentation: Record<string, number>; activity: BatchActivity; files: { id: string; name: string; status: string }[] };
export type Activity = { id: number; stage: string; code: string; level: string; message: string; occurred_at: string; metadata: Row };
export type PreparationJob = { id: string; segment_key: string; status: 'queued' | 'running' | 'completed' | 'failed'; total: number; processed: number; predicted: number; unavailable: number; reused: number; member_count: number; error_code: string; updated_at: string };
export type Audience = { preparation?: PreparationJob | null; key: string; name: string; description: string; state: string; member_count: number; total_customers: number; predicted_count: number; unavailable_count: number; membership_configured: boolean; pending_jobs: number; last_computed_at: string | null; campaign: { enabled: false; label: string; reason: string }; note: string };
export type Card = { id: number; key: string; name: string; category: string; kind: string; unit: string; dimensions: string[] };
export type Metric = Card & { results: Record<string, Row | Row[]>; unavailable: Record<string, string>; sources: Record<string, { name: string; currency: string | null }>; note: string };
