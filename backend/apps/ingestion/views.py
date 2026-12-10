from django.db import DatabaseError, IntegrityError
from django.http import FileResponse, Http404
from rest_framework.parsers import MultiPartParser
from rest_framework.response import Response

from core.api import BoundedJSONParser, ProcessingAPIView
from .authentication import IngestionAuthentication
from .models import Batch, Source
from .serializers import (SourceSerializer, SourceCurrencySerializer, CreateBatchSerializer, MapSerializer,
                          ReviewSerializer, RevisionSerializer, PageSerializer, EventsQuerySerializer)
from . import services
from .storage import storage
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


class SourceView(IngestionView):
    """PATCH /api/ingestion/sources/<id>/ - declare the currency of an older source, once."""

    def patch(self, request, source_id):
        data = self.validated(SourceCurrencySerializer, request.data)
        sources = Source.objects.filter(id=source_id, store_id=request.user.store_id)
        # One conditional update, so two concurrent requests cannot both succeed.
        if sources.filter(currency__isnull=True).update(currency=data["currency"]):
            source = sources.get()
            return Response({"id": str(source.id), "namespace": source.namespace, "name": source.name,
                             "currency": source.currency, "analytics_profile": source.analytics_profile})
        if not sources.exists():
            raise Http404  # Never reveal sources of another store.
        raise services.Conflict("This source already has a currency; it cannot be changed.")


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


def queued(request, batch_id, kind, payload, inline_response):
    """Queue a server-side job. Tests run it inline and keep the original responses."""
    from .background import enqueue, inline, job_summary
    batch, job, _ = enqueue(request.user, batch_id, kind, payload)
    batch.refresh_from_db()
    if inline():
        return inline_response(batch, job)
    return Response({**services.batch_detail(batch), "job": job_summary(job)}, status=202)


class MapView(IngestionView):
    def post(self, request, batch_id):
        data = self.validated(MapSerializer, request.data)
        return queued(request, batch_id, "map", data, lambda batch, job: Response(services.batch_detail(batch)))


class ReviewView(IngestionView):
    def post(self, request, batch_id):
        batch = services.review_batch(request.user, batch_id, **self.validated(ReviewSerializer, request.data))
        return Response(services.batch_detail(batch))


class RetryMappingView(IngestionView):
    def post(self, request, batch_id):
        from .serializers import RetryMappingSerializer
        data = self.validated(RetryMappingSerializer, request.data)
        data["files"] = [{**item, "file_id": str(item["file_id"])} for item in data["files"]]
        return queued(request, batch_id, "remap", data, lambda batch, job: Response(services.batch_detail(batch)))


class ValidateView(IngestionView):
    def post(self, request, batch_id):
        data = self.validated(RevisionSerializer, request.data)
        return queued(request, batch_id, "validate", data, lambda batch, job: Response(
            services.batch_detail(batch), status=200 if job.result.get("valid") else 422))


class ProcessView(IngestionView):
    def post(self, request, batch_id):
        data = self.validated(RevisionSerializer, request.data)
        return queued(request, batch_id, "process", data, lambda batch, job: Response(
            services.batch_detail(batch), status=200))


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
        from rest_framework import serializers
        from .serializers import StrictSerializer

        class Input(StrictSerializer):
            file_id = serializers.UUIDField()
            column = serializers.CharField(max_length=255)
        data = self.validated(Input, request.data)
        data["file_id"] = str(data["file_id"])
        return queued(request, batch_id, "retry_column", data, lambda batch, job: Response(job.result))


class StopMappingView(IngestionView):
    def post(self, request, batch_id):
        from .background import stop_mapping
        batch = stop_mapping(request.user, batch_id)
        return Response(services.batch_detail(batch))


class ResumeMappingView(IngestionView):
    def post(self, request, batch_id):
        from .background import inline, job_summary, resume_mapping
        batch, job, _ = resume_mapping(request.user, batch_id)
        batch.refresh_from_db()
        if inline():
            return Response(services.batch_detail(batch))
        return Response({**services.batch_detail(batch), "job": job_summary(job)}, status=202)
