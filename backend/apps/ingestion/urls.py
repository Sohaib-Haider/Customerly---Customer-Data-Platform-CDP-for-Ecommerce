from django.urls import path
from .views import RetryMappingView, ColumnRetryView, InspectView, BatchStatusView
from .views import (SourcesView, BatchesView, BatchView, MapView, ResumeMappingView, ReviewView,
                    ValidateView, ProcessView, RetrySegmentsView, DownloadView, JobsView, EventsView)

app_name = "ingestion"
urlpatterns = [
    path("batches/<uuid:batch_id>/retry-column/", ColumnRetryView.as_view(), name="retry-column"),
    path("batches/<uuid:batch_id>/inspect/", InspectView.as_view(), name="inspect"),
    path("sources/", SourcesView.as_view(), name="sources"),
    path("batches/", BatchesView.as_view(), name="batches"),
    path("batches/<uuid:batch_id>/", BatchView.as_view(), name="batch"),
    path("batches/<uuid:batch_id>/status/", BatchStatusView.as_view(), name="batch-status"),
    path("batches/<uuid:batch_id>/jobs/", JobsView.as_view(), name="jobs"),
    path("batches/<uuid:batch_id>/events/", EventsView.as_view(), name="events"),
    path("batches/<uuid:batch_id>/map/", MapView.as_view(), name="map"),
    path("batches/<uuid:batch_id>/resume-mapping/", ResumeMappingView.as_view(), name="resume-mapping"),
    path("batches/<uuid:batch_id>/remap/", RetryMappingView.as_view(), name="remap"),
    path("batches/<uuid:batch_id>/review/", ReviewView.as_view(), name="review"),
    path("batches/<uuid:batch_id>/validate/", ValidateView.as_view(), name="validate"),
    path("batches/<uuid:batch_id>/process/", ProcessView.as_view(), name="process"),
    path("batches/<uuid:batch_id>/retry-segments/", RetrySegmentsView.as_view(), name="retry-segments"),
    path("batches/<uuid:batch_id>/files/<uuid:file_id>/", DownloadView.as_view(), name="download"),
]
