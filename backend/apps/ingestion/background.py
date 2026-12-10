"""Server-side batch jobs: the browser queues work, a worker runs it.

Reloading, closing or leaving the page only changes what the page shows. A job
holds a short lease that its worker renews; after a crash or restart the lease
expires and another worker continues the same job. Mapping continues from its
saved per-column progress.
"""
from datetime import timedelta
import logging
import threading
import uuid

from django.conf import settings
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from rest_framework.exceptions import APIException

from .activity import emit, operation
from .authentication import IngestionPrincipal
from .models import Batch, BatchJob
from . import services

logger = logging.getLogger(__name__)

MAPPING_KINDS = {"map", "remap", "retry_column"}
STAGES = {"map": "mapping", "remap": "mapping", "retry_column": "mapping", "validate": "preprocessing", "process": "saving"}
MAX_ATTEMPTS = 3
AUTO_RESUME_LIMIT = 3
UNFINISHED = "Mapping is still finishing some columns; it continues automatically."


def lease_seconds():
    return getattr(settings, "INGESTION_JOB_LEASE_SECONDS", 60)


def inline():
    return getattr(settings, "INGESTION_JOBS_INLINE", False)


def job_summary(job):
    if job is None:
        return None
    now = timezone.now()
    waiting = job.status == "queued" and now - job.created_at > timedelta(seconds=10)
    return {"id": str(job.id), "kind": job.kind, "stage": STAGES.get(job.kind), "status": job.status,
            "error": job.error or None, "attempts": job.attempts, "created_at": job.created_at,
            "started_at": job.started_at, "finished_at": job.finished_at, "waiting_for_worker": waiting,
            "result": job.result if job.kind == "validate" else {}}


def latest_job(batch):
    return batch.batch_jobs.order_by("-created_at").first()


# ---------------------------------------------------------------- guards

def _mapping_guard(kind, data):
    def guard(batch):
        services.reconcile_mapping_state(batch)
        state = services.mapping_state(batch)
        if kind == "remap":
            if state["run_state"] == "running":
                raise services.Conflict("Wait for mapping to finish before retrying AI suggestions.")
            if state["run_state"] == "interrupted":
                raise services.Conflict(UNFINISHED)
            if data.get("failed_only") and not state["counts"]["failed"] and not services.has_failed_rows(batch):
                raise services.Conflict("No failed files right now.")
    return guard


def _precheck_retry_column(batch, data):
    from rest_framework import serializers
    services.writable(batch)
    if services.mapping_state(batch)["run_state"] == "running":
        raise services.Conflict("Wait for mapping to finish.")
    try:
        file = batch.files.get(id=data["file_id"])
    except batch.files.model.DoesNotExist:
        raise serializers.ValidationError("Select a file from this upload.") from None
    if file.status not in services.TERMINAL_FILE_STATUSES:
        raise services.Conflict(UNFINISHED)
    if data["column"] not in (file.document or {}).get("source", {}).get("columns", []):
        raise serializers.ValidationError("Select a detected column from this file.")
    row = next((item for item in (file.document or {}).get("mappings", [])
                if item.get("source_column") == data["column"]), None)
    if row is None:
        raise serializers.ValidationError("Select a detected column from this file.")


# ---------------------------------------------------------------- queueing

def enqueue(principal, batch_id, kind, payload):
    """Queue one action; an identical active job is returned instead of a second one."""
    if kind not in BatchJob.KINDS:
        raise ValueError(kind)
    payload = {key: str(value) if isinstance(value, uuid.UUID) else value for key, value in payload.items()}
    with transaction.atomic():
        batch = services.batch_for(principal, batch_id, lock=True)
        active = batch.batch_jobs.filter(status__in=BatchJob.ACTIVE).first()
        if active is not None:
            if active.kind == kind and (kind != "retry_column" or active.payload == payload):
                return batch, active, False
            raise services.Conflict(f"Wait for the current {STAGES[active.kind]} to finish.")
        if "revision" in payload:
            services.check_revision(batch, payload["revision"])
        if kind == "retry_column":
            _precheck_retry_column(batch, payload)
        elif kind == "remap":
            _mapping_guard(kind, payload)(batch)
        elif kind in {"validate", "process"} and services.mapping_state(batch)["run_state"] == "running":
            raise services.Conflict("Wait for mapping to finish.")
        job = BatchJob.objects.create(batch=batch, store_id=batch.store_id, requested_by=principal.store_user_id,
                                      kind=kind, payload=payload)
        if not inline():
            emit(batch, STAGES[kind], "job.queued", {
                "map": "Mapping is queued and starts in a moment.", "remap": "AI retry is queued.",
                "retry_column": f"AI retry for {payload.get('column')} is queued.",
                "validate": "Preprocessing is queued and starts in a moment.",
                "process": "Saving is queued and starts in a moment."}[kind], metadata={"job_id": str(job.id)})
    if inline():
        run(job, raise_errors=True)
        job.refresh_from_db()
    return batch, job, True


STOPPED = "stopped"
STOPPED_MESSAGE = "Mapping stopped. Press Resume mapping to continue."


def mapping_stopped(batch):
    """True while the user's Stop is in force: the latest job is a stopped mapping job."""
    job = latest_job(batch)
    return job is not None and job.status == STOPPED and job.kind in MAPPING_KINDS


def stop_mapping(principal, batch_id):
    """Stop the running or queued mapping job; nothing resumes until the user presses Resume."""
    with transaction.atomic():
        batch = services.batch_for(principal, batch_id, lock=True)
        active = batch.batch_jobs.select_for_update().filter(status__in=BatchJob.ACTIVE).first()
        if active is not None and active.kind not in MAPPING_KINDS:
            raise services.Conflict(f"Mapping is not running; {STAGES[active.kind]} is.")
        lease = bool(batch.active_operation_id) and batch.active_stage == "mapping"
        if active is None and not lease:
            raise services.Conflict("Mapping is not running.")
        if active is None:
            # A mapping run without a job (old runs): record the stop so it is not resumed automatically.
            active = BatchJob.objects.create(batch=batch, store_id=batch.store_id, requested_by=principal.store_user_id,
                                             kind="map", payload={"revision": batch.revision})
        # Clearing the lease token makes the worker's own completion a no-op, and
        # releasing the batch lease makes its next checkpoint stop the run.
        active.status, active.error, active.finished_at = STOPPED, STOPPED_MESSAGE, timezone.now()
        active.lease_token = active.lease_until = None
        active.save()
    if lease:
        services._reconcile_stale_lease(batch, force=True)
    services.reconcile_mapping_state(Batch.objects.get(id=batch_id))
    batch = Batch.objects.get(id=batch_id)
    emit(batch, "mapping", "mapping.stopped", STOPPED_MESSAGE, level="warning")
    return batch


def resume_mapping(principal, batch_id):
    """Continue a stopped mapping run from its saved progress."""
    batch = services.batch_for(principal, batch_id)
    if not mapping_stopped(batch):
        raise services.Conflict("Mapping is not stopped.")
    return enqueue(principal, batch_id, "map", {"revision": batch.revision})


# ---------------------------------------------------------------- running

def _release_dead_operation(batch_id):
    """A reclaimed job's previous worker died: free its batch lease and pause its columns."""
    batch = Batch.objects.get(id=batch_id)
    if not batch.active_operation_id:
        return
    if batch.active_stage == "mapping":
        services._reconcile_stale_lease(batch, force=True)
        return
    with transaction.atomic():
        locked = Batch.objects.select_for_update().get(id=batch_id)
        if locked.active_operation_id:
            emit(locked, locked.active_stage or "mapping", "operation.interrupted",
                 "The server restarted during this step; it is continuing automatically.", level="warning")
            locked.active_operation_id, locked.active_stage, locked.operation_started_at = None, "", None
            locked.save(update_fields=["active_operation_id", "active_stage", "operation_started_at"])


def retry_column(principal, batch_id, file_id, column):
    """Run the mapping pipeline again for one column and save it into the file's document."""
    from pathlib import Path
    import tempfile
    from apps.mapping.llm import GeminiColumnClient, LLMError
    from apps.mapping.mapper import flag_document_collisions, map_csv
    from .relationships import auto_links
    from .compiler import read_file
    from .storage import storage

    with transaction.atomic():
        batch = services.batch_for(principal, batch_id, lock=True)
        file = batch.files.select_for_update().get(id=file_id)
        document = dict(file.document or {})
        rows, retry_count = [], 0
        for current in document.get("mappings", []):
            if current.get("source_column") == column:
                retry_count = int(current.get("retry_count", 0)) + 1  # informational; retries are unlimited
                current = {**current, "retry_count": retry_count}
            rows.append(current)
        file.document = {**document, "mappings": rows}
        file.save(update_fields=["document"])
    row = next(item for item in rows if item.get("source_column") == column)
    error = None
    try:
        ai = GeminiColumnClient(manual_retry=True)
    except LLMError:
        ai = None  # the name rules still run; only the AI step is unavailable
    read_file(file)
    with tempfile.TemporaryDirectory(prefix="customerly-column-") as directory:
        path = Path(directory) / "upload.csv"
        with storage().open(file.storage_name, "rb") as handle:
            path.write_bytes(handle.read())
        result = map_csv(path, retry_columns=[column], llm_client=ai, use_llm=ai is not None).to_dict()
    mapping = next(item for item in result["mappings"] if item["source_column"] == column)
    mapping["retry_count"] = retry_count
    error = result["llm"].get("error")
    if ai is None:
        error = None
        if not (mapping.get("target_table") and mapping.get("target_column")):
            mapping = {**row, "ai_outcome": "request_failed", "ai_attempts": 0, "ai_error_code": None,
                       "retry_count": retry_count,
                       "ai_message": "AI mapping is unavailable. Check the provider configuration and retry."}
            error = mapping["ai_message"]
    with transaction.atomic():
        locked = batch.files.select_for_update().get(id=file_id)
        document = dict(locked.document or {})
        saved = []
        for current in document.get("mappings", []):
            if current.get("source_column") == column:
                # A failed attempt keeps an existing target; only its outcome is updated.
                keep_target = not (mapping.get("target_table") and mapping.get("target_column"))
                current = ({**mapping, "target_table": current.get("target_table"),
                            "target_column": current.get("target_column"),
                            "method": current.get("method"), "status": current.get("status")}
                           if keep_target and current.get("target_table") else mapping)
            saved.append(current)
        # The merged file goes through the rest of the mapping pipeline:
        # clash check, then links worked out from the final targets.
        locked.document = flag_document_collisions({**document, "mappings": saved})
        # Failed columns and the file's AI error describe the rows as they are now,
        # not an earlier run: a column that this retry settled stops counting as failed.
        still_failed = [row.get("source_column") for row in locked.document["mappings"] if services._mapping_row_failed(row)]
        progress = locked.document.get("mapping_progress")
        if progress is not None:
            locked.document["mapping_progress"] = {**progress, "failed_columns": still_failed}
        if not still_failed and (locked.document.get("llm") or {}).get("error"):
            locked.document["llm"] = {**locked.document["llm"], "error": None}
        locked.document["links"] = auto_links(locked)
        locked.save(update_fields=["document"])
        services.unskip_retried(services.Batch.objects.select_for_update().get(id=batch_id), locked, [column])
        mapping = next(item for item in locked.document["mappings"] if item.get("source_column") == column)
        emit(batch, "mapping", "mapping.column_retried",
             f"Retry finished for {column}." if not error else f"Retry for {column} did not succeed.",
             level="warning" if error else "success", metadata={"file_id": str(file_id), "column": column})
    return {"file_id": str(file_id), "column": column, "mapping": mapping, "error": error}


def execute(job):
    """Run one job's action; returns the job result."""
    from .remapping import retry_mapping
    principal = IngestionPrincipal(job.store_id, job.requested_by)
    data = dict(job.payload)
    if job.attempts > 1 or data.pop("auto", False):
        # Continuing after a restart (or an automatic resume): use the current
        # revision, never restart, and let mapping continue its saved progress.
        _release_dead_operation(job.batch_id)
        data["revision"] = Batch.objects.values_list("revision", flat=True).get(id=job.batch_id)
        data["restart"] = False
    if job.kind == "map":
        with operation(principal, job.batch_id, data["revision"], "mapping", force=bool(data.get("restart"))):
            services.map_batch(principal, job.batch_id, data["revision"], use_llm=data.get("use_llm", True),
                               restart=bool(data.get("restart")))
        return {}
    if job.kind == "remap":
        with operation(principal, job.batch_id, data["revision"], "mapping", guard=_mapping_guard("remap", data)):
            retry_mapping(principal, job.batch_id, data["revision"], data["files"], failed_only=data.get("failed_only", False))
        return {}
    if job.kind == "retry_column":
        return retry_column(principal, job.batch_id, data["file_id"], data["column"])
    if job.kind == "validate":
        with operation(principal, job.batch_id, data["revision"], "preprocessing") as token:
            _, valid = services.validate_batch(principal, job.batch_id, data["revision"], token=token)
        return {"valid": valid}
    if job.kind == "process":
        with operation(principal, job.batch_id, data["revision"], "saving"):
            services.process_batch(principal, job.batch_id, data["revision"])
        return {}
    raise ValueError(job.kind)


def _short_reason(exc):
    if isinstance(exc, APIException):
        detail = exc.detail
        if isinstance(detail, list) and detail:
            detail = detail[0]
        if isinstance(detail, dict) and detail:
            detail = next(iter(detail.values()))
            detail = detail[0] if isinstance(detail, list) and detail else detail
        return str(detail)[:500]
    return "This step failed on the server. Start it again; your uploaded files are safe."


def _complete(job, token, *, result=None, error=None):
    with transaction.atomic():
        current = BatchJob.objects.select_for_update().get(id=job.id)
        if token is not None and current.lease_token != token:
            return  # Another worker took over this job.
        current.status = "failed" if error else "completed"
        current.error = error or ""
        current.result = result or {}
        current.finished_at = timezone.now()
        current.lease_token, current.lease_until = None, None
        current.save()


def _heartbeat(job_id, token, stopped):
    from django.db import connections
    try:
        while not stopped.wait(max(5, lease_seconds() // 3)):
            BatchJob.objects.filter(id=job_id, lease_token=token).update(
                lease_until=timezone.now() + timedelta(seconds=lease_seconds()))
    finally:
        connections.close_all()


def run(job, *, token=None, raise_errors=False):
    """Execute a claimed (or inline) job and record its outcome."""
    if token is None:
        BatchJob.objects.filter(id=job.id).update(status="running", attempts=job.attempts + 1,
                                                 started_at=timezone.now())
        job.refresh_from_db()
    stopped = threading.Event()
    beat = None
    if token is not None:
        beat = threading.Thread(target=_heartbeat, args=(job.id, token, stopped), daemon=True)
        beat.start()
    try:
        result = execute(job)
    except Exception as exc:  # recorded as the job's short, user-facing reason
        if not isinstance(exc, APIException):
            logger.exception("Batch job %s (%s) failed", job.id, job.kind)
        _complete(job, token, error=_short_reason(exc))
        if raise_errors:
            raise
    else:
        _complete(job, token, result=result)
    finally:
        stopped.set()
        if beat is not None:
            beat.join(timeout=5)


def claim():
    """Lease the oldest queued job, or a running job whose worker stopped renewing it."""
    now = timezone.now()
    with transaction.atomic():
        job = (BatchJob.objects.select_for_update(skip_locked=True)
               .filter(Q(status="queued") | Q(status="running", lease_until__lt=now))
               .order_by("created_at").first())
        if job is None:
            return None, None
        if job.attempts >= MAX_ATTEMPTS:
            job.status, job.error, job.finished_at = "failed", "Stopped after 3 attempts. Start it again when ready.", now
            job.lease_token = job.lease_until = None
            job.save()
            return job, None
        token = uuid.uuid4()
        job.status, job.attempts, job.lease_token = "running", job.attempts + 1, token
        job.lease_until = now + timedelta(seconds=lease_seconds())
        job.started_at = job.started_at or now
        job.save()
    return job, token


def resume_interrupted():
    """Queue an automatic resume for mapping left unfinished without a job (old runs, crashes)."""
    queued = 0
    candidates = Batch.objects.filter(status__in=["mapping", "mapping_failed"], active_operation_id__isnull=True)
    for batch in candidates.exclude(batch_jobs__status__in=BatchJob.ACTIVE)[:20]:
        if mapping_stopped(batch):
            continue  # the user stopped it; only Resume continues it
        if batch.batch_jobs.filter(kind="map", payload__auto=True).count() >= AUTO_RESUME_LIMIT:
            continue
        services.reconcile_mapping_state(batch)
        if not services.resumable_columns(batch):
            continue
        try:
            BatchJob.objects.create(batch=batch, store_id=batch.store_id, requested_by=batch.uploaded_by,
                                    kind="map", payload={"revision": batch.revision, "auto": True})
        except Exception:  # another worker queued it first (unique active job)
            continue
        emit(batch, "mapping", "job.queued", "Unfinished mapping is continuing automatically.")
        queued += 1
    return queued


def work_once():
    """Run at most one job. Returns True when a job was found."""
    job, token = claim()
    if job is None:
        return False
    if token is not None:
        run(job, token=token)
    return True


def worker_loop(stopped, idle_seconds=1.0):
    """Run jobs until ``stopped`` is set; used by the command and the dev-server thread."""
    from django.db import close_old_connections, connections
    last_scan = 0.0
    import time
    while not stopped.is_set():
        try:
            close_old_connections()
            found = work_once()
            if time.monotonic() - last_scan > 30:
                last_scan = time.monotonic()
                resume_interrupted()
        except Exception as exc:
            # Never print connection strings or raw driver messages.
            logger.warning("Ingestion worker step failed (%s); retrying.", type(exc).__name__)
            connections.close_all()
            found = False
            stopped.wait(5)
        if not found:
            stopped.wait(idle_seconds)
    connections.close_all()
