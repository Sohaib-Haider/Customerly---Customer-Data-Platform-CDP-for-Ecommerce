from django.urls import path
from .views import RetryMappingView, ColumnRetryView, BatchStatusView, StopMappingView, ResumeMappingView
from .views import (SourcesView, SourceView, BatchesView, BatchView, MapView, ReviewView,
                    ValidateView, ProcessView, DownloadView, EventsView)

app_name = "ingestion"
urlpatterns = [
    path("batches/<uuid:batch_id>/retry-column/", ColumnRetryView.as_view(), name="retry-column"),
    path("sources/", SourcesView.as_view(), name="sources"),
    path("sources/<uuid:source_id>/", SourceView.as_view(), name="source"),
    path("batches/", BatchesView.as_view(), name="batches"),
    path("batches/<uuid:batch_id>/", BatchView.as_view(), name="batch"),
    path("batches/<uuid:batch_id>/status/", BatchStatusView.as_view(), name="batch-status"),
    path("batches/<uuid:batch_id>/events/", EventsView.as_view(), name="events"),
    path("batches/<uuid:batch_id>/map/", MapView.as_view(), name="map"),
    path("batches/<uuid:batch_id>/stop-mapping/", StopMappingView.as_view(), name="stop-mapping"),
    path("batches/<uuid:batch_id>/resume-mapping/", ResumeMappingView.as_view(), name="resume-mapping"),
    path("batches/<uuid:batch_id>/remap/", RetryMappingView.as_view(), name="remap"),
    path("batches/<uuid:batch_id>/review/", ReviewView.as_view(), name="review"),
    path("batches/<uuid:batch_id>/validate/", ValidateView.as_view(), name="validate"),
    path("batches/<uuid:batch_id>/process/", ProcessView.as_view(), name="process"),
    path("batches/<uuid:batch_id>/files/<uuid:file_id>/", DownloadView.as_view(), name="download"),
]
