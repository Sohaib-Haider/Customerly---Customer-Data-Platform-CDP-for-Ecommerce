"""Durable upload, review, validation and transaction orchestration."""
import hashlib
import json
from pathlib import Path
import tempfile
import uuid

from django.core.files.base import ContentFile
from django.db import connection, transaction
from django.http import Http404
from django.core.serializers.json import DjangoJSONEncoder
from rest_framework.exceptions import APIException, ValidationError

from core.api import read_csv_upload, InputTooLarge
from apps.mapping.mapper import map_csv
from apps.mapping.models import MappingResult
from apps.mapping.review import apply_decisions, ReviewError
from .compiler import compile_batch, save_records, selection, NATURAL, fetch
from .models import Batch, UploadFile, Source, ReviewVersion, SegmentJob
from .storage import storage
from .activity import emit, file_progress
from .limits import MAX_BATCH_BYTES, MAX_BATCH_FILES


class Conflict(APIException):
    status_code = 409
    default_detail = "This batch has changed. Reload its current revision."


def serializable(value):
    return json.loads(json.dumps(value, cls=DjangoJSONEncoder))


def batch_for(principal, batch_id, lock=False):
    query = Batch.objects.select_related("source")
    if lock:
        query = query.select_for_update(of=("self",))
    try:
        return query.get(id=batch_id, store_id=principal.store_id)
    except Batch.DoesNotExist:
        raise Http404 from None


def check_revision(batch, revision):
    if batch.revision != revision:
        raise Conflict()


def writable(batch):
    if batch.status in {"saved", "completed", "segments_pending", "segments_failed"}:
        raise Conflict("This batch is already saved. Submit corrections in a new batch.")


def canonical_upload(file, batch, status):
    with connection.cursor() as cursor:
        cursor.execute("UPDATE ingestion_uploads SET status = %s WHERE id = %s AND store_id = %s",
                       [status, str(file.upload_id), str(batch.store_id)])


def create_batch(principal, source_id, request_key, files):
    if not 1 <= len(files) <= MAX_BATCH_FILES:
        raise ValidationError(f'A batch supports 1–{MAX_BATCH_FILES} CSV files.')
    if sum(upload.size for upload in files) > MAX_BATCH_BYTES:
        raise InputTooLarge(f'A batch may contain at most {MAX_BATCH_BYTES // (1024 * 1024)} MiB of CSV content.')
    try:
        source = Source.objects.get(id=source_id, store_id=principal.store_id)
    except Source.DoesNotExist:
        raise Http404 from None
    contents = []
    total = 0
    for upload in files:
        raw, columns, rows = read_csv_upload(upload)
        total += len(raw)
        if total > MAX_BATCH_BYTES:
            raise InputTooLarge(f'A batch may contain at most {MAX_BATCH_BYTES // (1024 * 1024)} MiB of CSV content.')
        contents.append((upload.name, raw, hashlib.sha256(raw).hexdigest(), len(rows)))
    hashes = [item[2] for item in contents]
    if len(set(hashes)) != len(hashes):
        raise ValidationError("The same CSV content appears more than once in this batch.")
    fingerprint = hashlib.sha256(json.dumps([str(source_id), sorted(hashes)]).encode()).hexdigest()
    saved_names = []
    try:
        with transaction.atomic():
            # Serialize creation for this store, including idempotency-key races.
            if connection.vendor == "postgresql":
                lock_id = int.from_bytes(hashlib.sha256(f"ingestion:create:{principal.store_id}".encode()).digest()[:8], "big", signed=True)
                with connection.cursor() as cursor:
                    cursor.execute("SELECT pg_advisory_xact_lock(%s)", [lock_id])
            existing = Batch.objects.filter(store_id=principal.store_id, request_key=request_key).first()
            if existing:
                if existing.fingerprint != fingerprint:
                    raise Conflict("This request_key already belongs to a different source or file set.")
                return existing, False
            batch = Batch.objects.create(store_id=principal.store_id, uploaded_by=principal.store_user_id,
                                         source=source, request_key=request_key, fingerprint=fingerprint)
            from django.utils import timezone
            for name, raw, digest, count in contents:
                file_id, upload_id = uuid.uuid4(), uuid.uuid4()
                storage_name = storage().save(f"{file_id.hex}.csv", ContentFile(raw))
                saved_names.append(storage_name)
                UploadFile.objects.create(id=file_id, batch=batch, upload_id=upload_id, original_name=Path(name).name,
                                          storage_name=storage_name, sha256=digest, size=len(raw), row_count=count)
                with connection.cursor() as cursor:
                    cursor.execute("""INSERT INTO ingestion_uploads
                        (id, store_id, uploaded_by, file_name, file_type, row_count, status, uploaded_at)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
                        [str(upload_id), str(principal.store_id), str(principal.store_user_id), Path(name).name,
                         "csv", count, "uploaded", timezone.now()])
            emit(batch, "upload", "upload.completed", "CSV files uploaded and stored privately.", level="success",
                 metadata={"files": len(contents), "rows": sum(item[3] for item in contents)})
            return batch, True
    except Exception:
        for name in saved_names:
            storage().delete(name)
        raise


def mapping_checkpoint(principal, batch_id, file, token, document):
    from django.utils import timezone
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        if batch.active_operation_id != token:
            raise Conflict('A newer mapping operation owns this batch.')
        file.document = document
        file.save(update_fields=['document'])
        progress = document['mapping_progress']
        emit(batch, 'mapping', 'mapping.group_saved', f'{file.original_name}: column group saved.',
            level='warning' if progress['failed_columns'] else 'success', metadata={'file_id': str(file.id),
            'completed_columns': len(progress['completed_columns']), 'pending_columns': len(progress['pending_columns']),
            'failed_columns': len(progress['failed_columns'])})
        batch.operation_started_at = timezone.now()
        batch.save(update_fields=['operation_started_at', 'updated_at'])


def map_batch(principal, batch_id, revision, use_llm=True, restart=False, resume_only=False):
    from django.utils import timezone
    from .compiler import read_file
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        check_revision(batch, revision)
        writable(batch)
        if resume_only:
            reconcile_mapping_state(batch)
            if not resumable_columns(batch):
                raise Conflict('Mapping is already finished; there is nothing to resume.')
        if not restart and not resume_only and batch.status in {'mapped', 'reviewed', 'validated', 'validation_failed'}:
            return batch  # Starting/resuming is idempotent; explicit AI retry is separate.
        token = batch.active_operation_id
        resume = not restart and (batch.status in {'mapping', 'mapping_failed'} or resume_only)
        batch.status, batch.report = 'mapping', {}
        if not resume:
            batch.review = {}
            batch.files.update(status='uploaded', document={}, approved_document={})
        if restart:
            emit(batch, 'mapping', 'mapping.reset', 'Mapping progress and current review cleared; restarting with the existing private CSVs.', level='warning')
        batch.save()
        file_ids = list(batch.files.order_by('id').values_list('id', flat=True))
    for file_id in file_ids:
        with transaction.atomic():
            batch = batch_for(principal, batch_id, lock=True)
            if batch.active_operation_id != token:
                raise Conflict('A newer mapping operation owns this batch.')
            file = batch.files.get(id=file_id)
            if resume and file.status in TERMINAL_FILE_STATUSES:
                continue
            file.status = 'mapping'
            file.save(update_fields=['status'])
            emit(batch, 'mapping', 'mapping.file_started', f'Mapping {file.original_name}.',
                 metadata={'file_id': str(file.id), 'file_name': file.original_name})
        try:
            read_file(file)
            with tempfile.TemporaryDirectory(prefix='customerly-ingestion-') as directory:
                path = Path(directory) / 'upload.csv'
                with storage().open(file.storage_name, 'rb') as handle:
                    path.write_bytes(handle.read())
                result = map_csv(path, use_llm=use_llm,
                    resume_document=file.document if resume else None,
                    progress_callback=lambda document: mapping_checkpoint(principal, batch_id, file, token, document))
            result.source_file = file.original_name
        except Exception as exc:
            with transaction.atomic():
                batch = batch_for(principal, batch_id, lock=True)
                if batch.active_operation_id != token:
                    raise Conflict('A newer mapping operation owns this batch.')
                document = dict(file.document)
                progress = document.get('mapping_progress')
                if progress:
                    document['mapping_progress'] = {**progress, 'active_columns': [], 'state': 'failed'}
                    file.document = document
                    file.save(update_fields=['document'])
                file.status = 'mapping_failed'
                file.save(update_fields=['status'])
                emit(batch, 'mapping', 'mapping.file_failed', f'Mapping failed for {file.original_name}; other files will continue.',
                     level='error', metadata={'file_id': str(file.id), 'error_type': type(exc).__name__})
            continue
        with transaction.atomic():
            batch = batch_for(principal, batch_id, lock=True)
            if batch.active_operation_id != token:
                raise Conflict('A newer mapping operation owns this batch.')
            document = result.to_dict()
            document = finalize_mapping_progress(document, progress_for_document(document))
            file.document, file.approved_document, file.status = document, {}, 'mapped'
            file.save(update_fields=['document', 'approved_document', 'status'])
            canonical_upload(file, batch, 'mapped')
            ai_error = bool(result.llm_info.get('error')) and use_llm
            emit(batch, 'mapping', 'mapping.file_completed',
                 f'{file.original_name}: mapping saved; AI suggestions need attention.' if ai_error else
                 f'{file.original_name}: mapping saved; approval is required.',
                 level='warning' if ai_error else 'success',
                 metadata={'file_id': str(file.id), 'file_name': file.original_name,
                           'summary': result.summary(), 'llm_used': bool(result.llm_info.get('used'))})
            batch.operation_started_at = timezone.now()
            batch.save(update_fields=['operation_started_at', 'updated_at'])
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        if batch.active_operation_id != token:
            raise Conflict('A newer mapping operation owns this batch.')
        batch.status = 'mapping_failed' if batch.files.exclude(status__in=TERMINAL_FILE_STATUSES).exists() else 'mapped'
        batch.revision += 1
        batch.save()
    return batch


def review_batch(principal, batch_id, revision, files, segment_options):
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        check_revision(batch, revision)
        writable(batch)
        reconcile_mapping_state(batch)
        if mapping_state(batch)['run_state'] != 'finished':
            raise Conflict('Mapping must finish before checking data issues or saving review changes.')
        if batch.status not in {"mapped", "reviewed", "validated", "validation_failed"}:
            raise Conflict("Map all files before reviewing this batch.")
        if batch.active_operation_id:
            raise Conflict("Wait for the current batch operation to finish before changing its review.")
        uploaded = {str(file.id): file for file in batch.files.all()}
        reviewed = [str(item["file_id"]) for item in files]
        if len(set(reviewed)) != len(reviewed) or set(reviewed) != set(uploaded):
            raise ValidationError("Review must include each file exactly once.")
        if segment_options.get("clv", {}).get("enabled") and not batch.source.currency:
            raise ValidationError("CLV requires the source's declared currency.")
        for decisions in files:
            file = uploaded[str(decisions["file_id"])]
            result = MappingResult.from_dict(file.document)
            try:
                corrected = [item["source_column"] for item in decisions["set_targets"]]
                if len(corrected) != len(set(corrected)):
                    raise ReviewError("Correct each source column at most once per review.")
                for group in (decisions["bindings"], decisions["calculations"]):
                    keys = [(item["target_table"], item["target_column"]) for item in group]
                    if len(keys) != len(set(keys)):
                        raise ReviewError("Each relationship/calculation target must appear at most once.")
                if set(decisions["reject"]) & (set(decisions["approve"]) | set(corrected)):
                    raise ReviewError("A column cannot be approved and rejected together.")
                apply_decisions(result, approve=decisions["approve"], reject=decisions["reject"],
                    set_targets=[(item["source_column"], item["target_table"], item["target_column"]) for item in decisions["set_targets"]],
                    approve_exact=decisions["approve_exact"], approve_suggested=decisions["approve_suggested"])
            except ReviewError as exc:
                raise ValidationError({"review": str(exc)}) from None
            targets = [(item.target_table, item.target_column) for item in result.mappings if item.status == "approved"]
            if len(targets) != len(set(targets)):
                raise ValidationError("Approved mappings contain duplicate canonical targets.")
            file.approved_document = result.to_dict()
            selection(file, decisions)  # validate relationship/calculation requests immediately
            file.status = "reviewed"
            file.save(update_fields=["approved_document", "status"])
            canonical_upload(file, batch, "reviewed")
        options = {"churn": {"enabled": True, "update_memberships": False}, **segment_options}
        batch.review = serializable({"files": files, "segment_options": options})
        batch.revision += 1
        batch.status, batch.report = "reviewed", {}
        batch.save()
        ReviewVersion.objects.create(batch=batch, revision=batch.revision,
                                     reviewed_by=principal.store_user_id, decisions=batch.review)
        emit(batch, "review", "review.completed", "Mapping decisions and file relationships approved.", level="success",
             metadata={"revision": batch.revision, "files": len(files)})
        return batch


def validate_batch(principal, batch_id, revision):
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        check_revision(batch, revision)
        writable(batch)
        reconcile_mapping_state(batch)
        if mapping_state(batch)['run_state'] != 'finished':
            raise Conflict('Mapping must finish before checking data issues.')
        if not batch.review:
            raise Conflict("Review the mappings and relationships first.")
        try:
            records, report = compile_batch(batch, progress=lambda file, report: file_progress(batch, file, report))
        except ValidationError as exc:
            batch.status = "validation_failed"
            batch.report = {"errors": serializable(exc.detail)}
            batch.save()
            return batch, False
        batch.status, batch.report = "validated", report
        batch.save()
        return batch, True


def process_batch(principal, batch_id, revision):
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        check_revision(batch, revision)
        if batch.status in {"saved", "completed", "segments_pending", "segments_failed"}:
            return batch  # Same revision: processing is idempotent.
        if batch.status != "validated":
            raise Conflict("Validate the current review successfully before processing.")
        if connection.vendor == "postgresql":
            lock_id = int.from_bytes(hashlib.sha256(f"ingestion:source:{batch.store_id}:{batch.source_id}".encode()).digest()[:8], "big", signed=True)
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_advisory_xact_lock(%s)", [lock_id])
        records, report = compile_batch(batch, progress=lambda file, report: file_progress(batch, file, report, stage="saving"))
        saved_counts = save_records(records)
        report.update(saved_counts)
        if saved_counts['skipped_existing']:
            total_skipped = sum(saved_counts['skipped_existing'].values())
            report['warnings'].append(f'{total_skipped} existing database records were skipped; their stored values were kept unchanged.')
        customers = {item["id"] for item in records["customers"].values() if item.get('_inserted')}
        for table in ("orders", "events", "message_sends", "coupon_redemptions"):
            customers.update(item["customer_id"] for item in records[table].values() if item.get("customer_id") and item.get("_inserted"))
            customers.update(item["_previous_customer_id"] for item in records[table].values() if item.get("_previous_customer_id") and item.get("_inserted"))
        for item in records["order_items"].values():
            if not item.get("_inserted"):
                continue
            for order_id in {item["order_id"], item.get("_previous_order_id", item["order_id"])}:
                order = fetch("orders", '"id" = %s AND "store_id" = %s', [order_id, str(batch.store_id)])
                if order:
                    customers.add(str(order[0]["customer_id"]))
        jobs = 0
        for customer_id in sorted(customers):
            for key, options in batch.review["segment_options"].items():
                if not options.get("enabled", True):
                    continue
                job_options = {name: value for name, value in options.items() if name != "enabled"}
                if key == "clv":
                    job_options["currency"] = batch.source.currency
                SegmentJob.objects.get_or_create(batch=batch, customer_id=customer_id, segment_key=key,
                                                 defaults={"options": job_options})
                jobs += 1
        with connection.cursor() as cursor:
            for file in batch.files.all():
                cursor.execute("DELETE FROM ingestion_column_mappings WHERE upload_id = %s", [str(file.upload_id)])
                document = MappingResult.from_dict(file.approved_document)
                for item in document.mappings:
                    if item.status == "approved" and item.has_target:
                        cursor.execute("""INSERT INTO ingestion_column_mappings
                            (id, upload_id, source_column, target_table, target_column, confidence, created_at)
                            VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                            [str(uuid.uuid4()), str(file.upload_id), item.source_column, item.target_table,
                             item.target_column, item.confidence, batch.updated_at])
                file.status = "saved"
                file.save(update_fields=["status"])
                canonical_upload(file, batch, "saved")
        batch.report = {**report, "affected_customers": len(customers), "segment_jobs": jobs}
        batch.status = "segments_pending" if jobs else "completed"
        batch.save()
        emit(batch, "segmentation", "segmentation.queued" if jobs else "segmentation.skipped",
             "Prediction work queued after saving." if jobs else "No prediction work was requested or needed.",
             metadata={"jobs": jobs, "affected_customers": len(customers)})
        # Durable jobs are committed first. The HTTP layer runs them afterwards;
        # a worker can also resume pending work if the request/server disappears.
        return batch


MAX_COLUMN_RETRIES = 3
TERMINAL_FILE_STATUSES = {'mapped', 'reviewed', 'validated', 'validation_failed', 'saved', 'completed', 'segments_pending', 'segments_failed'}
# Only files in these states can still have columns waiting for a mapping run.
RESUMABLE_FILE_STATUSES = {'uploaded', 'mapping', 'mapping_failed'}
# Batch states that claim mapping is complete; they must not coexist with unfinished files.
SETTLED_BATCH_STATUSES = {'mapping', 'mapped', 'reviewed', 'validated', 'validation_failed'}
FILE_PASS_MARKER = '__file__'  # whole-file pending work in mapping_file_states
JOB_STATUSES = ["pending", "completed", "failed", "superseded"]


def _mapping_row_failed(row):
    note = row.get('review_note') or ''
    return row.get('ai_outcome') == 'request_failed' or note.startswith(('llm_error:', 'llm_unavailable:'))


def _row_attempted(row, completed):
    note = row.get('review_note') or ''
    return (row.get('source_column') in completed or row.get('ai_attempts', 0) or row.get('target_column')
            or row.get('target_table') or note.startswith('unsupported_schema:'))


def _files(batch, files=None):
    return files if files is not None else list(batch.files.order_by('id'))


def mapping_file_states(batch, files=None):
    """Per-column state. A file that has finished mapping can never hold queued work.

    ``pending`` and ``running`` only exist in files whose status is still
    uploaded/mapping/mapping_failed. Leftover queue entries inside a settled
    file are unresolved, retryable columns (``failed``), never resumable ones.
    """
    states = []
    for file in _files(batch, files):
        document = file.document or {}
        progress = document.get('mapping_progress') or {}
        rows = {row.get('source_column'): row for row in document.get('mappings') or []}
        columns = list(dict.fromkeys([*(document.get('source', {}).get('columns') or []), *rows.keys()]))
        open_file = file.status in RESUMABLE_FILE_STATUSES
        active = set(progress.get('active_columns') or [])
        pending = set(progress.get('pending_columns') or [])
        failed = set(progress.get('failed_columns') or [])
        completed = set(progress.get('completed_columns') or [])
        column_states = {}
        for name in columns:
            row = rows.get(name) or {}
            leftover = name in active or name in pending
            if open_file and name in active:
                state = 'running'
            elif _mapping_row_failed(row) or name in failed:
                state = 'failed'
            elif open_file and name in pending:
                state = 'pending'
            elif not open_file and leftover and not (row.get('target_table') or row.get('target_column')):
                state = 'failed'
            elif _row_attempted(row, completed) or not open_file:
                state = 'completed'
            else:
                state = 'pending'
            column_states[name] = state
        if file.status in {'mapping', 'mapping_failed'} and not any(
                state in {'pending', 'running'} for state in column_states.values()):
            # The file itself still needs a pass (it failed before or after its
            # columns were settled), so Resume must stay available for it.
            column_states[FILE_PASS_MARKER] = 'pending'
        states.append({'file': file, 'document': document, 'progress': progress, 'columns': columns, 'column_states': column_states})
    return states


def mapping_counts(batch, file_states=None):
    counts = {'pending': 0, 'running': 0, 'completed': 0, 'failed': 0}
    for item in (file_states if file_states is not None else mapping_file_states(batch)):
        for state in item['column_states'].values():
            counts[state] += 1
    return counts


def _latest_event(batch):
    return batch.events.order_by('-id').values('id', 'occurred_at').first()


def mapping_heartbeat_at(batch, latest_event=None):
    if latest_event is None:
        latest_event = _latest_event(batch) or {}
    stamps = [stamp for stamp in (batch.operation_started_at, latest_event.get('occurred_at')) if stamp]
    return max(stamps, default=None)


def mapping_heartbeat_alive(batch, now=None, latest_event=None):
    from datetime import timedelta
    from django.conf import settings
    from django.utils import timezone
    now = now or timezone.now()
    last_beat = mapping_heartbeat_at(batch, latest_event)
    return bool(last_beat and now - last_beat < timedelta(seconds=getattr(settings, 'INGESTION_OPERATION_STALL_SECONDS', 300)))


def mapping_state(batch, *, ignore_lease=False, files=None, latest_event=None):
    """The single rule used by the API, Resume, review, preprocessing and retries.

    running      a live mapping lease, or a column active in an unfinished file
    interrupted  resumable columns are waiting (``resumable`` is true)
    finished     nothing is queued; Save/Check issues/preprocessing may proceed
    """
    from django.utils import timezone
    file_states = mapping_file_states(batch, files)
    counts = mapping_counts(batch, file_states)
    live_lease = bool(batch.active_operation_id and batch.active_stage == 'mapping'
                      and mapping_heartbeat_alive(batch, timezone.now(), latest_event))
    if counts['running'] or (live_lease and not ignore_lease):
        run_state = 'running'
    elif counts['pending']:
        run_state = 'interrupted'
    else:
        run_state = 'finished'
    return {'run_state': run_state, 'counts': counts, 'files': file_states,
            'resumable': run_state == 'interrupted'}


def resumable_columns(batch, files=None):
    """Columns a Resume request would actually process, grouped by file id."""
    result = {}
    for item in mapping_file_states(batch, files):
        names = [name for name, state in item['column_states'].items() if state == 'pending']
        if names:
            result[str(item['file'].id)] = names
    return result


def progress_for_document(document):
    completed, failed, pending = [], [], []
    for row in document.get('mappings') or []:
        name = row.get('source_column')
        note = row.get('review_note') or ''
        if _mapping_row_failed(row):
            failed.append(name)
            completed.append(name)
        elif row.get('ai_attempts', 0) or row.get('target_column') or row.get('target_table') or note.startswith('unsupported_schema:'):
            completed.append(name)
        else:
            pending.append(name)
    return {'completed_columns': completed, 'failed_columns': failed, 'pending_columns': pending,
            'active_columns': [], 'state': 'completed'}


def finalize_mapping_progress(document, progress=None):
    progress = progress or progress_for_document(document)
    pending = list(progress.get('pending_columns') or [])
    failed = list(dict.fromkeys([*(progress.get('failed_columns') or []), *pending]))
    rows = []
    for row in document.get('mappings') or []:
        if row.get('source_column') in pending:
            row = {**row, 'target_table': None, 'target_column': None, 'method': 'none',
                   'status': 'needs_review', 'review_note': 'llm_error: not attempted by this mapping run',
                   'ai_outcome': 'request_failed', 'ai_error_code': None,
                   'ai_message': 'This column was not attempted by the mapping run. Retry AI mapping to try again.'}
        rows.append(row)
    return {**document, 'mappings': rows, 'mapping_progress': {
        **progress, 'active_columns': [], 'pending_columns': [], 'failed_columns': failed,
        'completed_columns': [name for name in (progress.get('completed_columns') or []) if name not in pending],
        'state': 'completed'}}


def settle_leftover_progress(document):
    """Finalize queue entries left inside a file that already finished mapping.

    Columns that still hold a target keep it and count as completed; columns
    without one become retryable ``request_failed`` rows. Returns ``None`` when
    the document has no leftovers.
    """
    progress = (document or {}).get('mapping_progress') or {}
    leftover = list(dict.fromkeys([*(progress.get('pending_columns') or []), *(progress.get('active_columns') or [])]))
    if not leftover:
        return None
    rows = {row.get('source_column'): row for row in document.get('mappings') or []}
    unresolved = [name for name in leftover
                  if not ((rows.get(name) or {}).get('target_table') or (rows.get(name) or {}).get('target_column'))]
    completed = list(dict.fromkeys([*(progress.get('completed_columns') or []),
                                    *(name for name in leftover if name not in unresolved)]))
    return finalize_mapping_progress(document, {**progress, 'pending_columns': unresolved,
                                                'active_columns': [], 'completed_columns': completed})


def _reconcile_stale_lease(batch, latest_event=None):
    from .models import Batch as BatchModel
    if not batch.active_operation_id or batch.active_stage != 'mapping' or mapping_heartbeat_alive(batch, latest_event=latest_event):
        return False
    with transaction.atomic():
        locked = BatchModel.objects.select_for_update().get(id=batch.id)
        if not locked.active_operation_id or locked.active_stage != 'mapping' or mapping_heartbeat_alive(locked):
            return False
        for file in locked.files.select_for_update().order_by('id'):
            document = file.document or {}
            progress = document.get('mapping_progress')
            if progress and file.status in RESUMABLE_FILE_STATUSES:
                active = list(progress.get('active_columns') or [])
                pending = list(dict.fromkeys([*(progress.get('pending_columns') or []), *active]))
                completed = [name for name in (progress.get('completed_columns') or []) if name not in active]
                if active:
                    rows = []
                    for row in document.get('mappings') or []:
                        if row.get('source_column') in active:
                            row = {**row, 'ai_outcome': 'not_run',
                                   'ai_message': 'Mapping was interrupted before this column finished.'}
                        rows.append(row)
                    document = {**document, 'mappings': rows}
                document = {**document, 'mapping_progress': {
                    **progress, 'active_columns': [], 'pending_columns': pending,
                    'completed_columns': completed, 'state': 'interrupted'}}
                file.document = document
                file.save(update_fields=['document'])
            if file.status == 'mapping':
                file.status = 'mapping_failed'
                file.save(update_fields=['status'])
                canonical_upload(file, locked, 'mapping_failed')
        locked.active_operation_id, locked.active_stage, locked.operation_started_at = None, '', None
        locked.save(update_fields=['active_operation_id', 'active_stage', 'operation_started_at', 'updated_at'])
        emit(locked, 'mapping', 'mapping.interrupted',
             'Mapping stopped sending updates. Unfinished columns are paused until you resume mapping.',
             level='warning', metadata={'run_state': 'interrupted'})
        batch.active_operation_id = locked.active_operation_id
        batch.active_stage = locked.active_stage
        batch.operation_started_at = locked.operation_started_at
        batch.updated_at = locked.updated_at
    return True


def _repair_inconsistent_mapping(batch, files=None):
    """Make file documents, file statuses and the batch status agree.

    * a settled file (mapped or later) with leftover queue entries is finalized;
    * an unfinished file without a running operation is marked mapping_failed;
    * a batch claiming to be mapped while a file is unfinished becomes mapping_failed.
    Nothing runs while any batch operation holds the lease.
    """
    from .models import Batch as BatchModel
    if batch.active_operation_id or batch.status not in SETTLED_BATCH_STATUSES:
        return False
    files = _files(batch, files)
    needs_settle = any(file.status in TERMINAL_FILE_STATUSES and settle_leftover_progress(file.document or {}) is not None
                       for file in files)
    unfinished = [file for file in files if file.status in {'mapping', 'mapping_failed'}]
    stale_status = bool(unfinished) and batch.status != 'mapping_failed'
    # A dead run can also leave the batch saying "mapping" after every file settled.
    stuck_running = (batch.status == 'mapping' and bool(files)
                     and all(file.status in TERMINAL_FILE_STATUSES for file in files))
    if not needs_settle and not stale_status and not stuck_running:
        return False
    with transaction.atomic():
        locked = BatchModel.objects.select_for_update().get(id=batch.id)
        if locked.active_operation_id or locked.status not in SETTLED_BATCH_STATUSES:
            return False
        settled = []
        unfinished_names = []
        for file in locked.files.select_for_update().order_by('id'):
            if file.status in TERMINAL_FILE_STATUSES:
                document = settle_leftover_progress(file.document or {})
                if document is not None:
                    file.document = document
                    file.save(update_fields=['document'])
                    settled.append(file.original_name)
            elif file.status in {'mapping', 'mapping_failed'}:
                if file.status == 'mapping':
                    file.status = 'mapping_failed'
                    file.save(update_fields=['status'])
                    canonical_upload(file, locked, 'mapping_failed')
                unfinished_names.append(file.original_name)
        if unfinished_names and locked.status != 'mapping_failed':
            locked.status = 'mapping_failed'
            locked.save(update_fields=['status', 'updated_at'])
        elif not unfinished_names and locked.status == 'mapping' and all(
                file.status in TERMINAL_FILE_STATUSES for file in locked.files.all()):
            locked.status = 'mapped'
            locked.save(update_fields=['status', 'updated_at'])
        if settled:
            emit(locked, 'mapping', 'mapping.repaired',
                 'Leftover queued columns in finished files were marked unresolved; retry them or map them manually.',
                 level='warning', metadata={'files': settled})
        changed = batch.status != locked.status or bool(settled)
        batch.status = locked.status
        batch.updated_at = locked.updated_at
    return changed


def reconcile_mapping_state(batch, files=None, latest_event=None):
    """Recover a dead mapping lease and repair contradictory mapping records."""
    changed = _reconcile_stale_lease(batch, latest_event)
    if changed:
        files = None
    changed = _repair_inconsistent_mapping(batch, files) or changed
    return changed


def _activity(batch, files, latest_event, state):
    from datetime import timedelta
    from django.conf import settings
    from django.utils import timezone
    now = timezone.now()
    can_resume = bool(batch.active_operation_id and batch.operation_started_at and
        now - batch.operation_started_at >= timedelta(seconds=getattr(settings, 'INGESTION_OPERATION_TIMEOUT_SECONDS', 1800)))
    active_ai_columns = []
    for file in files:
        progress = (file.document or {}).get('mapping_progress') or {}
        if progress.get('active_columns') and file.status in RESUMABLE_FILE_STATUSES:
            active_ai_columns.append({'file_id': str(file.id), 'file_name': file.original_name,
                                      'columns': progress['active_columns']})
    llm_active = bool(active_ai_columns) and bool(batch.active_operation_id) and batch.active_stage == 'mapping' and not can_resume
    last_beat = mapping_heartbeat_at(batch, latest_event)
    stalled = bool(batch.active_operation_id and batch.active_stage == 'mapping' and not can_resume and not llm_active and
        last_beat and now - last_beat >= timedelta(seconds=getattr(settings, 'INGESTION_OPERATION_STALL_SECONDS', 300)))
    return {"run_state": state['run_state'], "counts": state['counts'], "resumable": state['resumable'],
            "operation_id": str(batch.active_operation_id) if batch.active_operation_id else None,
            "can_resume": can_resume, "stalled": stalled,
            "stage": batch.active_stage or None, "started_at": batch.operation_started_at,
            "llm_active": llm_active, "active_ai_columns": active_ai_columns if llm_active else [],
            "latest_event_id": latest_event.get('id')}


def _load_state(batch):
    """Load files and the latest event once, reconcile, then compute the mapping state."""
    files = list(batch.files.order_by('id'))
    latest_event = _latest_event(batch) or {}
    if reconcile_mapping_state(batch, files, latest_event):
        files = list(batch.files.order_by('id'))
        latest_event = _latest_event(batch) or {}
    state = mapping_state(batch, files=files, latest_event=latest_event)
    return files, latest_event, state


def _segmentation_counts(batch):
    from django.db.models import Count
    counts = dict.fromkeys(JOB_STATUSES, 0)
    for row in batch.jobs.values('status').annotate(total=Count('id')):
        if row['status'] in counts:
            counts[row['status']] = row['total']
    return counts


def batch_detail(batch):
    files, latest_event, state = _load_state(batch)
    return {"id": str(batch.id), "source_id": str(batch.source_id), "status": batch.status,
            "revision": batch.revision, "uploaded_by": str(batch.uploaded_by),
            "created_at": batch.created_at, "updated_at": batch.updated_at,
            "activity": _activity(batch, files, latest_event, state),
            "review": batch.review, "report": batch.report,
            "files": [{"id": str(file.id), "name": file.original_name, "sha256": file.sha256,
                       "rows": file.row_count, "status": file.status, "document": file.document,
                       "approved_document": file.approved_document} for file in files],
            "segmentation": _segmentation_counts(batch)}


def batch_status(batch):
    """Small polling payload: everything the screens watch, without mapping documents."""
    files, latest_event, state = _load_state(batch)
    return {"id": str(batch.id), "source_id": str(batch.source_id), "status": batch.status,
            "revision": batch.revision, "created_at": batch.created_at, "updated_at": batch.updated_at,
            "activity": _activity(batch, files, latest_event, state),
            "files": [{"id": str(file.id), "name": file.original_name, "status": file.status} for file in files],
            "segmentation": _segmentation_counts(batch)}
