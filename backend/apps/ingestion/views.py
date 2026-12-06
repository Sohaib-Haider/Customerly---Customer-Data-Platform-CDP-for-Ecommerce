from django.db import DatabaseError, IntegrityError
from django.http import FileResponse, Http404
from rest_framework.parsers import MultiPartParser
from rest_framework.response import Response

from core.api import BoundedJSONParser, ProcessingAPIView
from .authentication import IngestionAuthentication
from .models import Batch, Source
from .serializers import (SourceSerializer, CreateBatchSerializer, MapSerializer,
                          ReviewSerializer, RevisionSerializer, PageSerializer, EventsQuerySerializer)
from . import services
from .jobs import run_jobs
from .storage import storage
from .activity import operation
from .limits import upload_limits


class IngestionView(ProcessingAPIView):
    authentication_classes = [IngestionAuthentication]
    parser_classes = [BoundedJSONParser]

    def handle_exception(self, exc):
        if isinstance(exc, OSError):
            return Response({"detail": "Private upload storage is unavailable; check its configured path and permissions."}, status=503)
        if isinstance(exc, IntegrityError):
            return Response({"detail": "A canonical constraint or concurrent update blocked this operation; no partial business save was accepted."}, status=409)
        if isinstance(exc, DatabaseError):
            return Response({"detail": "Ingestion storage is unavailable; check database configuration and migrations."}, status=503)
        return super().handle_exception(exc)

    def validated(self, serializer, data):
        value = serializer(data=data)
        value.is_valid(raise_exception=True)
        return dict(value.validated_data)


class SourcesView(IngestionView):
    def get(self, request):
        return Response({"sources": list(Source.objects.filter(store_id=request.user.store_id).order_by("namespace").values(
            "id", "namespace", "name", "currency", "analytics_profile")), 'upload_limits': upload_limits()})

    def post(self, request):
        data = self.validated(SourceSerializer, request.data)
        source, created = Source.objects.get_or_create(store_id=request.user.store_id, namespace=data["namespace"], defaults=data)
        if any(getattr(source, key) != value for key, value in data.items()):
            raise services.Conflict("This source namespace is already registered with different immutable metadata.")
        return Response({"id": str(source.id), **data}, status=201 if created else 200)


class BatchesView(IngestionView):
    parser_classes = [MultiPartParser]

    def get(self, request):
        from .serializers import BatchListSerializer
        query = self.validated(BatchListSerializer, request.query_params)
        request_key = query.pop('request_key', None)
        source_id = query.pop('source_id', None)
        rows = Batch.objects.filter(store_id=request.user.store_id).order_by("-created_at", "id")
        if source_id is not None:
            rows = rows.filter(source_id=source_id)
        if request_key is not None:
            rows = rows.filter(request_key=request_key)
        page = rows[query["offset"]:query["offset"] + query["limit"]]
        return Response({"count": rows.count(), **query, "results": list(page.values(
            "id", "source_id", "status", "revision", "created_at", "updated_at"))})

    def post(self, request):
        data = self.validated(CreateBatchSerializer, request.data)
        batch, created = services.create_batch(request.user, **data)
        return Response(services.batch_detail(batch), status=201 if created else 200)


class BatchView(IngestionView):
    def get(self, request, batch_id):
        return Response(services.batch_detail(services.batch_for(request.user, batch_id)))


class BatchStatusView(IngestionView):
    """Lightweight polling endpoint: batch/run state and file statuses, no mapping documents."""
    def get(self, request, batch_id):
        return Response(services.batch_status(services.batch_for(request.user, batch_id)))


class JobsView(IngestionView):
    def get(self, request, batch_id):
        batch = services.batch_for(request.user, batch_id)
        query = self.validated(PageSerializer, request.query_params)
        jobs = batch.jobs.order_by("customer_id", "segment_key")
        page = jobs[query["offset"]:query["offset"] + query["limit"]]
        return Response({"count": jobs.count(), **query, "results": list(page.values(
            "id", "customer_id", "segment_key", "status", "attempts", "options", "result", "updated_at"))})


class EventsView(IngestionView):
    def get(self, request, batch_id):
        batch = services.batch_for(request.user, batch_id)
        query = self.validated(EventsQuerySerializer, request.query_params)
        page = list(batch.events.filter(id__gt=query["after"]).order_by("id").values(
            "id", "operation_id", "stage", "code", "level", "message", "metadata", "occurred_at")[:query["limit"] + 1])
        results = page[:query["limit"]]
        return Response({"batch_id": str(batch.id), "results": results, "has_more": len(page) > query["limit"],
                         "next_after": results[-1]["id"] if results else query["after"],
                         "activity": {"operation_id": batch.active_operation_id, "stage": batch.active_stage or None,
                                      "started_at": batch.operation_started_at}, "status": batch.status})


class MapView(IngestionView):
    def post(self, request, batch_id):
        data = self.validated(MapSerializer, request.data)
        with operation(request.user, batch_id, data["revision"], "mapping", force=bool(data["restart"])):
            batch = services.map_batch(request.user, batch_id, **data)
        batch.refresh_from_db()
        return Response(services.batch_detail(batch))


class ResumeMappingView(MapView):
    """Resume saved mapping checkpoints; completed and failed columns are retained."""
    def post(self, request, batch_id):
        from rest_framework import serializers
        from .serializers import StrictSerializer
        class Input(StrictSerializer):
            revision = serializers.IntegerField(min_value=0)
        data = self.validated(Input, request.data)
        def guard(batch):
            services.reconcile_mapping_state(batch)
            state = services.mapping_state(batch)['run_state']
            if state == 'running':
                raise services.Conflict('Wait for mapping to finish before resuming.')
            if state == 'finished':
                raise services.Conflict('Mapping is already finished; there is nothing to resume.')
        with operation(request.user, batch_id, data['revision'], 'mapping', guard=guard):
            batch = services.map_batch(request.user, batch_id, data['revision'], use_llm=True, restart=False, resume_only=True)
        batch.refresh_from_db()
        return Response(services.batch_detail(batch))


class ReviewView(IngestionView):
    def post(self, request, batch_id):
        batch = services.review_batch(request.user, batch_id, **self.validated(ReviewSerializer, request.data))
        return Response(services.batch_detail(batch))


class RetryMappingView(IngestionView):
    def post(self, request, batch_id):
        from .serializers import RetryMappingSerializer
        from .remapping import retry_mapping
        data = self.validated(RetryMappingSerializer, request.data)
        def guard(batch):
            services.reconcile_mapping_state(batch)
            state = services.mapping_state(batch)
            if state['run_state'] == 'running':
                raise services.Conflict('Wait for mapping to finish before retrying AI suggestions.')
            if state['run_state'] == 'interrupted':
                raise services.Conflict('Resume mapping first to finish unfinished columns.')
            if data['failed_only'] and not state['counts']['failed']:
                raise services.Conflict('No failed files right now.')
        with operation(request.user, batch_id, data['revision'], 'mapping', guard=guard):
            batch = retry_mapping(request.user, batch_id, **data)
        batch.refresh_from_db()
        return Response(services.batch_detail(batch))


class ValidateView(IngestionView):
    def post(self, request, batch_id):
        data = self.validated(RevisionSerializer, request.data)
        with operation(request.user, batch_id, data["revision"], "preprocessing"):
            batch, valid = services.validate_batch(request.user, batch_id, **data)
        batch.refresh_from_db()
        return Response(services.batch_detail(batch), status=200 if valid else 422)


class ProcessView(IngestionView):
    def post(self, request, batch_id):
        data = self.validated(RevisionSerializer, request.data)
        with operation(request.user, batch_id, data["revision"], "saving"):
            batch = services.process_batch(request.user, batch_id, **data)
        run_jobs(batch.id, limit=100)
        batch.refresh_from_db()
        return Response(services.batch_detail(batch), status=202 if batch.status == "segments_pending" else 200)


class RetrySegmentsView(IngestionView):
    def post(self, request, batch_id):
        data = self.validated(RevisionSerializer, request.data)
        batch = services.batch_for(request.user, batch_id)
        services.check_revision(batch, data["revision"])
        if batch.status not in {"segments_pending", "segments_failed", "completed"}:
            raise services.Conflict("Save the batch before retrying predictions.")
        run_jobs(batch.id, limit=100, retry_failed=True)
        batch.refresh_from_db()
        return Response(services.batch_detail(batch), status=202 if batch.status == "segments_pending" else 200)


class DownloadView(IngestionView):
    def get(self, request, batch_id, file_id):
        batch = services.batch_for(request.user, batch_id)
        try:
            file = batch.files.get(id=file_id)
            if not file.storage_name:
                raise Http404
            handle = storage().open(file.storage_name, "rb")
        except (batch.files.model.DoesNotExist, FileNotFoundError):
            raise Http404 from None
        return FileResponse(handle, as_attachment=True, filename=file.original_name, content_type="text/csv")


class ColumnRetryView(IngestionView):
    """Request a fresh AI suggestion for one column after mapping has finished."""
    def post(self, request, batch_id):
        from django.db import transaction
        from rest_framework import serializers
        from .serializers import StrictSerializer
        from .compiler import read_file
        from apps.mapping.mapper import map_csv
        from apps.mapping.llm import GeminiColumnClient, LLMError
        from pathlib import Path
        import tempfile

        class Input(StrictSerializer):
            file_id = serializers.UUIDField()
            column = serializers.CharField(max_length=255)
        data = self.validated(Input, request.data)
        batch = services.batch_for(request.user, batch_id)
        services.writable(batch)
        services.reconcile_mapping_state(batch)
        state = services.mapping_state(batch)
        if state['run_state'] == 'running':
            raise services.Conflict('Wait for mapping to finish.')
        if batch.active_stage and batch.active_stage not in {'', 'mapping'}:
            raise services.Conflict('Wait for preprocessing or saving to finish.')
        try:
            file = batch.files.get(id=data['file_id'])
        except batch.files.model.DoesNotExist:
            raise serializers.ValidationError('Select a file from this upload.')
        if state['run_state'] == 'interrupted' and file.status not in services.TERMINAL_FILE_STATUSES:
            raise services.Conflict('Resume mapping first.')
        if data['column'] not in (file.document or {}).get('source', {}).get('columns', []):
            raise serializers.ValidationError('Select a detected column from this file.')
        row = next((dict(item) for item in (file.document or {}).get('mappings', [])
                    if item.get('source_column') == data['column']), None)
        if row is None:
            raise serializers.ValidationError('Select a detected column from this file.')
        with transaction.atomic():
            locked = services.batch_for(request.user, batch_id, lock=True)
            locked_file = locked.files.get(id=data['file_id'])
            document = dict(locked_file.document or {})
            rows = []
            retry_count = None
            for current in document.get('mappings', []):
                if current.get('source_column') == data['column']:
                    retry_count = int(current.get('retry_count', 0))
                    if retry_count >= services.MAX_COLUMN_RETRIES:
                        raise services.Conflict('No retries left for this column.')
                    current = {**current, 'retry_count': retry_count + 1}
                    retry_count += 1
                rows.append(current)
            document['mappings'] = rows
            locked_file.document = document
            locked_file.save(update_fields=['document'])
        try:
            ai = GeminiColumnClient(manual_retry=True)
        except LLMError:
            row.update(ai_outcome='request_failed', ai_attempts=0, ai_error_code=None, retry_count=retry_count,
                       ai_message='AI mapping is unavailable. Check the provider configuration and retry.')
            return Response({'file_id': str(file.id), 'column': data['column'], 'mapping': row,
                             'error': row['ai_message']})
        read_file(file)
        with tempfile.TemporaryDirectory(prefix='customerly-column-') as directory:
            path = Path(directory) / 'upload.csv'
            with storage().open(file.storage_name, 'rb') as handle:
                path.write_bytes(handle.read())
            result = map_csv(path, retry_columns=[data['column']],
                             llm_client=ai).to_dict()
        mapping = next(item for item in result['mappings'] if item['source_column'] == data['column'])
        mapping['retry_count'] = retry_count
        return Response({'file_id': str(file.id), 'column': data['column'],
                         'mapping': mapping, 'error': result['llm'].get('error')})


class InspectView(IngestionView):
    def post(self, request, batch_id):
        from .inspection import inspect_batch
        data = self.validated(RevisionSerializer, request.data)
        batch = inspect_batch(request.user, batch_id, **data)
        return Response(services.batch_detail(batch))
