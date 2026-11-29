# Customerly frontend implementation

**Current audience behavior:** Prepare audiences queues background jobs (HTTP 202). The page polls durable progress for churn and CLV separately and refreshes actual counts after saved batches. It no longer loops through model work in browser POST requests. See the latest background preparation section below.

Implemented: 17 November 2026. This is the repository-based frontend in
`frontend/`, connected to the existing Django API contract. It is not a hosted
Sites project or an implementation of signup/signin.

## Architecture and files

React, TypeScript and Vite power the app. React Router handles browser routes;
Lucide provides icons and Decimal.js formats monetary strings without first
converting them to floating point. Fonts are bundled locally through Fontsource,
not loaded from a third-party font server. SVG charts and illustrations are
native frontend components; no AI-generated customer/product photos are used.

| File/module | Responsibility |
|---|---|
| `src/App.tsx` | Sidebar, responsive navigation, header search, connection dialog, recent uploads and route boundary |
| `src/api.ts` | Shared authenticated requests, structured errors, query encoding and private downloads |
| `src/connection.tsx` | Memory-only operator token and reconnect/expiry UI |
| `src/hooks.ts` | Abortable read resources, refresh/polling and debounced search |
| `src/format.ts` | Decimal-safe display, source-unit formatting and dates |
| `src/types.ts` | Shared backend response contracts |
| `src/components/ui.tsx` | Consistent forms/status notices, modal focus handling, pagination, confirmation and campaign placeholder |
| `src/components/charts.tsx` | Source-aware area chart and customer/activity donut |
| `src/components/illustrations.tsx` | Blue/purple data illustration |
| `src/pages/Dashboard.tsx` | Overview and grouped full KPI catalog |
| `src/pages/Uploads.tsx` | Upload history, source/file submission, batch workflow and activity feed |
| `src/pages/Review.tsx` | Explicit field decisions, bindings, calculations, identities and model membership settings |
| `src/pages/Customers.tsx` | Customer directory, Customer 360 and paginated histories/order details |
| `src/pages/Audiences.tsx` | Churn/CLV cards and actual member lists |
| `src/styles.css` | Blue/white design, semantic accents and responsive layouts |
| `src/test/` | API transport, formatting and approval-policy tests |
| `tests/workspace.spec.ts` | Browser flow and responsive checks with contract fixtures |

The frontend makes same-origin `/api` requests. No server implementation,
database credentials or table-write logic is copied into the browser. Backend
authorization, canonical validation, prediction eligibility and saving remain
authoritative.

## Routes and visual design

| Route | Screen |
|---|---|
| `/` | Overview dashboard |
| `/metrics` | All 19 KPI cards grouped by category |
| `/uploads` | Paginated import history |
| `/uploads/new` | Source selection/registration and multiple CSV upload |
| `/uploads/:id` | Detected-data review, mandatory preprocessing/save, reports and activity |
| `/customers` | Searchable paginated customer directory |
| `/customers/:id` | Customer 360 with overview and history tabs |
| `/audiences` | Two current audience cards |
| `/audiences/:key` | Paginated membership list and summary |

Visual references informed the white sidebar, light blue canvas, rounded
white cards, sparse illustrations and customer-profile structure. Teal, purple,
amber and green distinguish data/state without replacing textual labels.
Charts only use values returned by the API; no demonstration records are
silently mixed into the connected workspace.

Disconnected screens use useful empty states rather than fabricated totals.
The temporary connection dialog is isolated so a future authentication flow
can replace it. Customer avatars use available initials/identifiers; absent
photos, names, birthdays and other unsupported fields are not invented.

## Authentication and transport

An operator must issue an existing backend store-user token. The connection
dialog verifies it through `GET /api/ingestion/sources/` before activating it.
The token remains in React memory: it is not hardcoded, put in a URL, saved
in local/session storage or printed to logs. Page reloads intentionally require
reconnection. Replacing a token invalidates read resources; disconnecting clears
the protected view. Current APIs do not yet accept Supabase login JWTs.

Requests send Bearer authorization. JSON requests set Content-Type;
multipart requests let the browser set its boundary. GET uses no-store and
abortable resource reads. No automatic POST retry is performed. A 401 opens
reconnection, while typed errors preserve full validation response data so
the UI can show the backend report.

## Upload and approval flow

1. Select an existing source or create one with an actual namespace, data
   profile and currency. Metadata remains subject to backend validation.
2. Select/drop CSVs. Frontend checks `.csv`, the 50-file limit, 5 MiB per file
   and 100 MiB batch cap. The backend still validates encoding, structure,
   headers, row counts and content.
3. Send repeated `files` multipart fields, `source_id` and a generated
   `request_key`. Preserve the same key after a failed request; changing files
   or selected source generates a new key.
4. Navigate to the returned batch and automatically start mapping for a new
   uploaded batch. Resuming an already mapped/saved batch does not remap it.
5. Display each original attribute with the proposed destination and method.
   Confidence is explanatory, never approval. The user explicitly approves,
   corrects or ignores primary mappings. Bulk approval is an explicit click.
6. Advanced settings allow source-key bindings, supported date/multiply/channel
   calculations, occurrence identity columns and opt-in exact-row deduplication.
   Controls mirror the backend's closed supported operations; they do not send
   arbitrary expressions. Every file needs applicable approved input; an entirely
   unrelated file requires starting a batch without it.
7. Churn is enabled by default, matching ingestion. CLV requires declared GBP
   source data plus an explicit observation date. Membership updates require
   a user-entered threshold. No threshold is silently chosen for either model.
8. **Approve & preprocess** submits the current review, runs validation, then
   calls process only after success. A 422 displays the saved validation report
   and never triggers process. Already validated batches can resume saving,
   which still invokes the backend's mandatory save-time revalidation.
9. Only a successful save response displays the checkmark/confetti dialog.
   It distinguishes saved data from pending predictions. Failed prediction
   work does not present the already imported records as lost.

The form is locked during submission. The original business values/identifiers
remain protected by ingestion's policy; this interface never says filling or
deduplication occurred unless supported by the actual report/events. Standalone
preprocessing defaults are not substituted for the protected import policy.

## Progress, restoration and retries

Batch detail supplies status/revision/active operation. The events endpoint
supplies ordered real timestamps. The batch page accumulates cursor events
and polls while a request, active operation or prediction work remains. The
feed is not a fabricated timer or a percentage estimate. Backend step events
can arrive after the stage transaction commits, as documented in ingestion.

Upload history can reopen durable reviews/reports. Client state is not the
authoritative saved review; the frontend consumes returned revisions instead
of guessing them. Errors remain actionable, downloads use authenticated blob
requests, and job retries use `retry-segments/`, not another import.

Async batch reads are generation-checked across route/token changes so a late
response cannot replace a newer customer's/store's view. Read-resource hooks
abort obsolete requests. The backend's revision/operation locks continue to
protect writes even if the user reloads during a request.

## Dashboard and metrics

Overview uses the existing total-customer, total-revenue, total-order,
average-order-value and revenue-by-month cards, audience summaries and latest
batch history. The all-metrics screen loads the KPI catalog and renders its
categories and permitted breakdown options.

Customer totals may combine disjoint source counts in the selected scope;
money is displayed separately per source/currency. Revenue charts select one
source rather than combining unlike currencies. Source unavailability reasons
remain accessible. No arbitrary previous-period growth percentage or unsupported
date filter is displayed.

The frontend renders charts; their aggregation comes from backend results.
It never computes whole-store totals from one paginated customer table. Monetary
strings use Decimal for formatting; model probabilities are displayed as
percentages with their saved computation time and context.

## Customer 360

Directory search supports source IDs, email and phone with source filtering.
Profile reads are read-only and never trigger prediction. Sections include
available contact attributes, per-source actual purchases, behavior counts,
stored churn/CLV results, memberships and optional stored feature snapshots.
Orders, events, messages and coupons load in separate paginated tabs. Order
detail shows original stored quantities, prices and discount fields without
subtracting discounts twice.

Unavailable predictions and absent data have explicit states. Actual observed
net revenue is separate from future CLV. Messaging purchase flags are not
invented order-attributed revenue. Feature timestamps remain visible because
opening a profile does not refresh the stored feature row.

## Audience cards and memberships

Exactly two current segment types are shown: churn risk and future high-value /
CLV. Cards show actual membership counts, availability/configuration state and
last computation time. Clicking opens the saved membership list; customers link
to their existing Customer 360 pages. Predictions alone do not create membership.

Each card has a grey disabled Create campaign button, lock icon and accessible
Coming soon tooltip. No campaign sending, editing or fake activation is wired.
Membership policy is configured explicitly in upload review; there is no hidden
rule assigning all customers with a prediction to an audience.

## Responsive behavior and accessibility

Desktop uses a fixed sidebar and roomy card grids. Tablet layouts collapse
content columns; mobile uses a toggled sidebar, stacked panels and horizontally
scrollable data tables. Forms have labels, keyboard focus is visible, modals
trap/restore focus and close on Escape, and navigation has a skip link. Reduced
motion disables confetti and other animation. SVG charts include labels and
focusable observations, with textual legends/captions.

## Startup, deployment and verification

See the [frontend README](../../../frontend/README.md) for commands. Vite serves
locally on port 5173 and proxies API/health paths to Django on port 8000, with
an optional backend-only environment override. Static production hosting needs
an SPA fallback and an actual `/api` reverse proxy; the dev proxy is not part
of `dist/`. Normal user authentication, HTTPS/deployment configuration, private
backend storage and worker supervision remain release prerequisites.

Build/type checks use `npm run build`; Vitest covers request/auth/multipart
behavior, non-retried writes, validation propagation, exact money and approved
field selection. Playwright checks desktop/mobile layouts, token connection,
upload → mapping → approval → validation → save, failed-validation blocking,
and audience/campaign behavior. Browser fixtures mirror the API contract and
do not write shared Supabase. Existing backend live verification remains a
separate check; a fixture test is not evidence that real Gemini is configured.

Final browser/build verification results are recorded after checks complete.

## Related guides

- [Ingestion implementation](../ingestion/ingestion-backend-implementation.md)
- [Customer 360 backend](../analytics/customer360-backend-implementation.md)
- [Segmentation and audience APIs](../segmentation/segmentation-backend-implementation.md)

### Automatic prediction refresh

PredictionRefresh runs after connecting/reloading, independently of the current page. It POSTs `/api/segments/refresh/` sequentially until remaining=false, stops on errors/disconnection, and refreshes displayed resources when complete. Existing saved predictions, including unavailable outcomes, are reused. The development token remains memory-only, so a browser reload still requires reconnection. Generated predictions do not invent membership policies; member counts and saved prediction counts remain distinct. See segmentation implementation notes for currency and historical observation-date rules.

### Explicit audience preparation (current behavior)

The Prepare audiences header button now opens a CLV revenue-cutoff dialog, then calls POST /api/audiences/prepare/ through prediction generation and paginated membership assignment. Churn uses the model's positive class; CLV uses the user-entered GBP cutoff. Progress and errors are shown, saved predictions are reused and customer lists read the resulting memberships. This replaces the automatic connection-time PredictionRefresh trigger. Non-JSON API responses now include HTTP status and endpoint with restart guidance instead of the generic unexpected-response message.

### Diagnosing proxy failures

The Vite development proxy now returns a JSON 502 explanation and logs a safe upstream error code when Django cannot be reached or its connection breaks. Restart npm run dev to load this configuration. Segmentation progress logs are in the Django terminal, with per-batch run IDs and detailed stages; see segmentation implementation notes. This does not establish the cause of a particular 502 without inspecting the running servers.

## Background audience preparation (current)

The Audiences header button still asks for an explicit CLV revenue cutoff, then sends one POST to /api/audiences/prepare/. HTTP 202 returns durable jobs rather than making the browser wait for model execution. There is no repeated browser loop performing inference.

The page polls /api/audiences/jobs/ and /api/audiences/ every two seconds after each previous response completes. Churn and CLV each show waiting/processing/completed/failed, checked/total customers, predicted/unavailable/reused counts and last update time. Member pages also poll for saved customer lists. These are frequent database-backed updates after each committed batch, not WebSocket events or per-row animation. Failed segments show a safe error code; the same button resumes their checkpoint. Completed segments notify resource hooks once per job pair, avoiding refresh loops. Token changes discard preparation UI state and stale POST responses.

A background worker must run in a separate terminal: python backend/manage.py process_segment_jobs --watch --workers 2 --batch-size 100. If it is absent, queued jobs remain visible as waiting for a worker. Browser closure or reconnection does not stop the jobs. Production needs a supervised worker process. The operational table migration was applied to the configured database. Existing normal sign-in remains deferred.

Audience counts come from real saved memberships. Churn uses the classifier's positive label; CLV uses the requested GBP cutoff. The backend bulk-saves predictions, memberships and job counters in the same transaction. Old predictions are reused; incomplete data is shown as unavailable rather than fabricated. See the latest segmentation implementation section for the queue contract, lease recovery, bounded histories and benchmark results.

### Customer-specific availability in Customer 360

The profile now hides unavailable or unscored prediction cards, sections with no recorded purchase/activity/message/coupon data, empty audience memberships, missing contact fields, and null/blank recorded attributes and stored features. History tabs are offered only when the summary reports records for that customer. If a selected history tab becomes unavailable after refreshing or switching customers, the view falls back to Overview. A remaining single card spans the available grid width.

This is frontend presentation only: no database values, eligibility rules, API results or prediction outputs change. Genuine numeric zero and boolean false values remain visible when they belong to recorded data, including valid zero-valued model predictions. A zero activity count with no events hides the behavior card instead of suggesting that missing evidence proves no behavior. The frontend production build passed.


### Expanded upload selection — 28 November 2026

The upload page accepts up to 50 CSVs and 100 MiB combined, retaining 5 MiB and 10,000 data rows per file. Validation messages and dropzone guidance use upload_limits returned by GET /api/ingestion/sources/, with matching fallback defaults. Prediction workers remain unchanged; file-count limits do not control model-worker concurrency. Duplicate CSV content is still rejected by the backend.

### Retry AI mapping controls — 28 November 2026

The mapping-review page provides Retry AI mapping on each field, Retry AI mapping for this file on each file, and Retry AI mapping for all files above the review. These call the scoped ingestion remap endpoint with the current revision and only pending/unmodified fields. Approved, ignored and manually edited fields are protected; all- or file-level retries skip those fields. Relationships, calculation settings and segment settings remain unchanged in the review form. The form no longer remounts merely because a retry advances the batch revision. Returned targets remain pending until explicitly approved. Busy controls are disabled, activity logs record retries, and scrubbed AI errors are visible instead of a generic fallback notice.

### File-by-file mapping progress — 28 November 2026

Mapping progress now lists every file as waiting, mapping, done, failed, or finished with AI attention required. Backend documents/events commit per file, so polling renders completed file tables while the remaining files continue. Files without a mapping document show a waiting/running placeholder instead of accessing missing metadata. ReviewForm merges arriving documents into its current state and preserves edited/approved/ignored fields. Approval is blocked while initial mapping is active or incomplete; Retry remaining files resumes an interrupted or partially failed initial mapping after the operation lease clears.

The existing mapping HTTP action still performs the work; this is not a new background mapping queue. Results already committed per file survive a later error. Scoped field/file/all-file AI retries also publish file results incrementally. Gemini model and quota settings are unchanged. Free Gemini access is limited by project/model request/token quotas; increasing upload capacity or prediction-worker count does not increase those API limits.

### Manual mapping start and completed-first results — 28 November 2026

Uploading now navigates to the batch without any startMapping route-state flag. Opening, reloading or remounting BatchPage only reads status; mapping POSTs require the user's Detect & map fields or explicit AI-retry click. The upload action is labeled Upload files to distinguish storage from mapping. An already-running backend request is still polled; removing the automatic trigger does not cancel it.

The mapping progress summary is compact and shows completion/processing/waiting/failure counts plus the current file above results. The full status list is collapsed by default. Review cards are ordered completed first, followed by processing, failed and waiting files. State updates still use original file indices/IDs so reordering does not mix manual choices between files. Tests cover stale historical startMapping route state, remounts, explicit click-to-map and completed-first rendering.

Only frontend/docs/tests were changed for this presentation update, so it does not trigger a Django code reload or modify the active database operation. A read-only check of the reported batch found older mapped documents with a mapping activity flag and no newer event progress; status polling by itself does not establish that Gemini requests are executing. Clearing a stale operation or restarting a run requires a separate recovery action, not an automatic side effect of page reload.

### Mapping row outcomes — 28 November 2026

A legend and per-row labels distinguish AI-detected (blue), exact/alias (green), manual (purple), unresolved or unavailable AI (light red), and no suitable current schema target as explicitly assessed by AI (darker rose). Missing-key/network/quota failures and legacy unknown reasons use unresolved, never unsupported. Each field can show its recorded AI attempts out of three for that invocation. Explicit manual retries start another bounded invocation; automatic retries are capped and SDK retry multiplication is disabled. Successful/definitively unsupported results stop before the cap. These changes do not add schema fields or approve suggested mappings automatically.

### Explicit resume controls — 28 November 2026

Upload files remains separate from Start mapping. Resume previous upload opens a saved server batch using its source-scoped request-key recovery metadata, without reposting files or starting mapping. If no server batch was saved, original files must be reselected; this is not byte-range upload resumption. Resume mapping reuses completed file/column checkpoints. Every group of five requests finishes its bounded attempts before another group starts; a remaining failure pauses the batch for an explicit resume. Column completion counts appear on file cards. No workflow restarts from a route-load effect. Expired activity leases expose an explicit recovery button through activity.can_resume; GET polling never takes over a run.

### Reset mapping option — 28 November 2026

Unsaved batch pages include Reset & start mapping again with a confirmation dialog. It clears current mapping/review/checkpoint state and restarts detection using the already uploaded originals. Resume remains the non-destructive option that reuses completed mappings. Reset is disabled during a live active operation, unavailable for saved batches, and requires fresh mapping approval afterward. Private uploaded CSVs and prior activity history are retained.


### Independent column retries (2026-11-28)

The row-level Retry AI mapping button sends `POST /api/ingestion/batches/{id}/retry-column/` with one `file_id` and one `column`. This authenticated, store-scoped suggestion endpoint does not acquire the batch operation lease, change revisions/checkpoints or write mapping documents. It can run while the main mapping request is active. Requests have their own per-row loading state and a separate process-local Gemini semaphore (up to five manual calls); they do not join the automatic groups of five or change their completion barrier. Both lanes still share the provider project quota. Each column retains the existing maximum of three attempts.

A successful manual suggestion stays in the current review form as a protected local edit, survives background polling, and is persisted through the normal explicit review/approval flow. It is not a durable checkpoint until review is submitted; reloading before approval discards this local suggestion. Unrelated fields, approvals and batch progress stay unchanged. File/all retry buttons continue using the existing batch operation endpoint.


### Updated completion rule: continue after exhausted columns (2026-11-28)

This supersedes earlier instructions that paused the whole mapping run after an exhausted column. Send up to five one-column requests concurrently. Each request settles by succeeding or exhausting its bounded attempts (maximum three; non-retryable failures may finish earlier). Wait for every request and its retries in the current group, then send the next group regardless of failed members. Finish all groups in a file before beginning the next CSV. An exhausted column stays unresolved for manual review or explicit retry; it never causes an infinite retry.

Checkpoint `completed_columns` means attempted/settled, including exhausted columns; `failed_columns` identifies unresolved attempted columns, and `pending_columns` means not yet attempted. Finished files use status `mapped` even if some AI suggestions need attention; their error information remains visible. This permits review of successful fields without blocking later CSVs. Genuine file-reading/processing failures are recorded as `mapping_failed` while other files continue. Resume skips already settled work; explicit retry/reset controls remain available. Individual row retry requests remain independent of the automatic group barrier.


### CLV currency conversion (2026-11-29)

CLV now accepts a declared source currency, including PKR and USD, when a valid reference conversion to GBP is available. The original fitted Random Forest PKL and its GBP training contract remain unchanged. No retraining is performed. Generic preprocessing, canonical stored prices/revenue, and KPI calculations are unchanged.

`segments/services/currency.py` retrieves historical PKR/GBP, USD/GBP, etc. reference rates from [Frankfurter v2](https://frankfurter.dev/). No API key is required. It sends only currency codes and the rate date, never customer data. A bounded process-local cache and lock avoid repeated requests across customers with the same source currency/date; the HTTP timeout is ten seconds. GBP uses an identity conversion and no network. Rates must be positive, finite, match the pair, not be future-dated relative to the requested date, and be no more than ten days old. Missing/invalid rates produce an explicit availability error rather than assumed rates. Worker FX outages fail the batch so its last committed checkpoint can be retried.

Conversion uses one observation-date reference rate (requested for the day before the exclusive observation cutoff, capped at the current day). After training-matched historical features are prepared, only `monetary`, `avg_order_value`, `max_single_order_value`, and `min_single_order_value` are multiplied by the rate to GBP, on a copied frame. Dates, counts, quantities and original purchase records are unchanged. This is a common-date valuation of the history, not per-transaction historical FX accounting. The saved final model scores GBP features. Its nonnegative GBP prediction is divided by the same rate to produce a source-currency estimate.

Prediction payloads contain `predicted_revenue`, `currency`, `predicted_revenue_gbp`, and `horizon_days`. Metadata records source/model currencies, provider, rate, effective date and conversion policy for audit. Customer profiles and audience tables render the returned currency. Single-customer API runs verify that the requested currency matches the source declaration. Individual, ingestion and vectorized worker paths use the same conversion helper.

The upload review now enables CLV whenever a source currency is declared (date/history requirements still apply); ingestion membership thresholds use that source currency, as shown beside the input. The shared Prepare audiences dialog continues to accept an explicitly labeled GBP cutoff because a store can have multiple source currencies. Its worker compares `predicted_revenue_gbp` to that cutoff, never PKR directly to GBP, while displaying predictions in their source currency. Existing valid saved predictions are reused. Explicit preparation reconsiders older currency-blocked unavailable results and FX-unavailable results. No automatic processing or database schema migration is introduced.

Verification uses fixed reference rates and synthetic purchase inputs to confirm conversion parity, unchanged source amounts, caching/error handling, worker persistence/membership, and enabled PKR selection. A live read-only PKR/GBP provider lookup also succeeded. These checks establish implementation behavior; no new country-specific model accuracy evaluation was performed.


### Automatic audience defaults (2026-11-29)

This supersedes earlier requirements for mandatory observation dates and membership thresholds in the user flow. Selecting a segment is enough. Membership updates default on in upload review. Churn uses the final classifier's predicted class 1, without asking the owner for a probability. CLV derives each customer's exclusive cutoff as the day after their latest stored purchase; the source currency comes from its declaration. Explicit dates and thresholds remain optional overrides under Advanced settings. Missing history remains unavailable; an automatic date does not invent purchases.

Automatic CLV membership selects the top 20% of eligible store customers with valid stored predictions, rounded up; zero eligible customers yields zero members. Ranking compares GBP-equivalent predictions across currencies and resolves ties by customer UUID, giving a deterministic member count. The fraction is a product audience rule, not an output learned by the model. Ranking reads saved predictions, does not retrain/re-score them, and does not change canonical business amounts.

`segments/services/membership.py` replaces the store's CLV memberships and records `top_20_percent` policy metadata on saved prediction payloads. Preparation workers defer automatic CLV ranking until all customer batches finish; ingestion workers run it after the selected prediction jobs complete. Individual explicit CLV API runs with membership enabled may rank immediately. Counts during scoring can retain the previous completed audience; final ranking updates them together. Churn membership can update with each batch.

`POST /api/audiences/prepare/` accepts an empty body and starts automatic preparation; optional `clv_threshold` retains the advanced GBP cutoff behavior. Internally, the existing preparation job numeric threshold field uses -1 for the automatic policy; public threshold serializers still reject negative inputs. This avoids a database migration. The direct CLV run endpoint also accepts omitted date/currency and derives them from the customer's stored history/source. Membership updates still require persistence.

The main Prepare audiences button runs directly without requesting extra values; a separate Advanced settings button opens overrides. Upload review hides technical inputs inside collapsed optional settings, omits blank values from API payloads, and describes the automatic rules. No processing starts merely by loading a page. Tests cover empty preparation requests, cross-currency top-20% ranking, automatic upload-job cutoff/membership, single-customer API defaults, and classifier-label membership.


### Import / Skip mapping decisions (2026-11-29)

The mapping review now shows only two column actions: Import and Skip. Valid mapped columns default to Import; unmapped columns default to Skip. Destination selection switches the column to Import; clearing it selects Skip. User edits are protected from polling and retries. Row/file AI retry remains available for untouched automatic choices. The UI submits the existing approved/set_targets and reject API fields internally, so no schema migration or wire-format change is needed. The Import & preprocess button is the explicit confirmation before cleaning and saving.

A file whose every column is explicitly rejected and has no relationships, calculations or occurrence identity selection is a skipped file. Backend selection validation accepts this case, compilation omits it, and activity/report warnings identify it as skipped. Original private uploads remain available but skipped values produce no canonical records. At least one useful selected field or relationship across the upload is still required, and normal identifier/relationship/required-field validation remains enforced. Entirely empty/no-record imports still fail.


### Failed-only retry buttons (2026-11-29)

Mapping review provides Retry failed mappings at two scopes: all files and an individual file. These send selected unresolved AI-attempted columns to the remap API with `failed_only: true`. Both frontend and backend exclude successful mappings, explicit unsupported-schema assessments and not-yet-attempted placeholders; saved decisions and manual edits remain protected. Missing-provider/API failure notes also qualify for retry. The existing mapper sends one column per request in groups of up to five, waits for each group's bounded attempts to settle (maximum three), then continues to the next group/file even after exhausted failures. Individual-row retry remains independent, and reset remains a separate start-from-scratch action.


### Per-column AI outcomes (2026-11-29)

Every mapping row now serializes `ai_outcome`, `ai_error_code`, `ai_message` and `ai_attempts`. Primary outcomes are `mapped` (schema-gated successful AI mapping), `request_failed` (provider/network/invalid-response failure), and `no_schema_match` (Gemini explicitly returned `resolution: unsupported_schema` with null target fields). A successful but uncertain/invalid/low-confidence suggestion remains `needs_review`; it must not be falsely represented as a confirmed absent schema field or a provider outage. Rule-only/unattempted columns use `not_run`. Existing JSON documents fall back to method/review-note classification without a database migration.

Gemini's structured response includes resolution and explanation. The prompt requires unsupported_schema only when the attribute meaning is understood and no allowed target exists. Every proposed target is checked against the canonical schema. No actual row values are sent. HTTP status and actual attempt counts are captured per failed column; a sibling's API error does not contaminate another column's result. Transient failures settle after up to three attempts, groups still wait for all five requests, and later groups/files continue. Non-retryable authentication/configuration failures can finish sooner.

The frontend shows a compact green AI Mapping result, red AI request failed with HTTP/attempt context and retry, or amber No schema match with a skipped-by-default explanation. Ambiguous successful responses have a separate neutral Needs review result. Confidence bars remain available for numerical confidence; low-confidence suggestions do not default to Import. Failed-only retry controls use structured request_failed results when available and exclude successful/no-schema outcomes. Legacy documents retain the earlier safe fallback.


### Insert-only business imports (2026-11-29)

Import & preprocess confirms the selected columns, performs the existing cleaning/validation, then inserts only canonical identities not already in the database. Existing customer/product/order/message identities are resolved within the same store and source namespace. Existing business records are reused for relationships and left unchanged, including their timestamps, even when the CSV provides different values. This supersedes the earlier patch/update behavior. New orders may still reference existing customers/products. Shared holiday reference rows are never inserted.

`compile_batch` resolves existing rows before validating new parent/child records against them, preserving the stored parent data. `save_records` skips known existing identities and uses INSERT ON CONFLICT(id) DO NOTHING as a final guard, never UPDATE. The saved report counts actual inserts and exposes `skipped_existing` counts plus a readable warning. Entirely previously imported uploads finish successfully with zero new records. Only inserted customers or customers affected by inserted related records receive new ingestion prediction jobs. Repeated processing of an already saved batch retains its existing idempotent return.

Occurrence identity remains deliberate: line/event IDs selected under advanced settings identify repeated occurrences across changed exports; without such keys the fallback remains source + file checksum + row position. Re-uploading the identical file is recognized, but reordered/changed files without stable occurrence IDs may represent new occurrences. Genuine repeated transactions are not removed by guessing from equal amounts or text. Different source namespaces are not automatically merged into one identity. No database schema migration or direct live data rewrite is performed. Tests verify preserved existing emails/timestamps, mixed existing/new customers, insert-only line amounts, and no new prediction jobs for wholly existing records.


### Read-only issue check before preprocessing/import (2026-11-29)

The review footer now offers Check data issues. It saves the current Import/Skip choices through the existing review endpoint, then calls `POST /api/ingestion/batches/{id}/inspect/` with the reviewed revision. This authenticated, store-scoped endpoint verifies file checksums and scans only selected mapping/relationship/calculation inputs. It never calls run_pipeline, performs model inference or writes canonical business rows. It persists aggregate counts and column-level counts only in the batch report, linked to the reviewed revision, so the summary survives reloads. No cleaned CSV or dataframe is stored between requests.

The preview shows per-file/overall blank cells, leading/trailing whitespace, repeated selected rows, and duplicates scheduled for removal under each file's explicit deduplicate setting. It uses the same blank/strip semantics as the existing cleaning path. Skipped files are excluded. It does not claim unsupported repairs: the ingestion path currently normalizes blank cells but disables automatic imputation, protects identifiers/amounts/dates/booleans, and removes repeated rows only when enabled. Invalid dates/numbers and missing required fields remain subject to normal validation. Preview notes explain these limits rather than promising fills or repairs that are disabled.

After checking, a Data check results panel exposes Preprocess & import. Only that click calls the unchanged validation/preprocessing and insert-only saving flow. Editing decisions, relationships, calculations or segment options, or retrying mappings, invalidates the local preview and requires another check. Review/reset/remap operations already clear the stored report/revision as applicable. The server rejects scanning stale revisions, active operations and uploads without a review. Existing API validate/process routes remain available for compatible clients; this change adds the explicit user interface gate rather than breaking their request contract.

Tests verify correct selected-only counts, duplicate-policy awareness, no cleaning/business writes during inspection, persisted preview/revision checks, and the two-click frontend sequence (review/inspect first, validate/process only after confirmation). The initial scan reads the original upload once; the pre-existing final cleaning/validation/save implementation is unchanged.


### Separate source workspace pages and CSV tabs (2026-11-29)

Sources now lists source cards only. Opening a source leads to Uploaded files. The workspace provides a source dropdown, a paginated upload selector, and separate Uploaded files / Mapping history / Preprocessing routes under `/sources/{sourceId}/...`. Sidebar child links expose these steps. Legacy `/uploads/{batchId}` links redirect to the corresponding source mapping history; new uploads open the uploaded-files page with the new batch selected. Source-filtered batch history is provided by the existing list endpoint's optional `source_id` UUID parameter, always within the authenticated store.

Uploaded files uses a responsive card grid with search, status filter, upload action, real status/date/row count and download. Opening a card targets that CSV's mapping tab. Mapping history displays one CSV tab at a time, preserving decisions across tab switches; the same fixed table layout, colored outcomes/confidence, row/file retries, overall failed-only retry and reset controls remain. Saved imports expose read-only mapping history. Overall actions still cover the entire selected upload rather than only the visible tab.

Check data issues saves the review, scans selected inputs and navigates to the separate Preprocessing page. Preprocess & import remains explicitly user-triggered. That page shows issue counts before processing, validation failures, and successful-save details afterwards. The compiler now records `issues_before` and `issues_after` counts per file for blanks, whitespace and repeated selected rows, without changing any cleaning settings. The success table uses these actual counts; it does not invent zero missing values or duplicate rows when the current configuration preserves them. Historical imports without those metrics are labeled Not recorded. No cleaned-data staging storage or schema migration is introduced.

Sources are not merged, business values are unchanged by this navigation work, and no mapping/preprocessing/import starts on page load. Activity remains visible on mapping/preprocessing pages. Tests cover tab switching during incremental mapping, file-card filtering/download links, source-filtered history and truthful before/after counts.


### Source upload progress layout (2026-11-29)

The source upload page now uses a compact CSV drop zone/Browse files control and individual file rows with file icon, name, size, transfer state, remove control and a slim progress bar. The unrelated side illustration is hidden on this page. File selection/removal and source switching are disabled during transfer. Validation/upload caps, source selection, manual mapping start and upload-intent recovery remain unchanged.

`ApiClient.upload` sends one atomic batch via XMLHttpRequest so browser upload progress events are available. It builds multipart Blob parts with explicit file byte ranges (without reading file contents into strings), preserving source_id, the stable request_key and uploaded filenames. Progress for each file is derived from actual transmitted bytes within that request, not timers or a made-up percentage. After a file reaches 100%, its state says Sent / confirming upload until the backend accepts the batch; 100% transfer alone is not reported as successful server storage. Auth renewal retries once after 401 using the same idempotency key. Failed connections preserve the recovery intent and show Retry upload. Per-file cancellation during the shared batch is not offered. Tests verify multipart headers/content, per-file progress offsets, authentication, locked controls and failure-free build.
