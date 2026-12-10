"""Preprocessing progress is committed while it runs, and stale outcomes are never written."""
import uuid
from unittest.mock import patch

import pytest
from django.db.models import F

from apps.ingestion import services
from apps.ingestion.authentication import IngestionPrincipal
from apps.ingestion.compiler import compile_batch
from apps.ingestion.models import ActivityEvent, Batch
from .test_ingestion import client, canonical_tables, customer_review  # noqa: F401 (fixtures)


def _principal(batch):
    return IngestionPrincipal(batch.store_id, batch.uploaded_by)


def _claim(batch_id):
    """Simulate the operation lease the background worker holds while preprocessing."""
    token = uuid.uuid4()
    Batch.objects.filter(id=batch_id).update(active_operation_id=token, active_stage="preprocessing")
    return token


def test_progress_events_survive_an_unexpected_failure(client):
    body = customer_review(client)
    batch = Batch.objects.get(id=body["id"])
    with patch("apps.ingestion.services.compile_batch", side_effect=RuntimeError("boom")):
        with pytest.raises(RuntimeError):
            services.validate_batch(_principal(batch), body["id"], body["revision"])
    # Committed before the failure instead of being rolled back with it.
    assert ActivityEvent.objects.filter(batch_id=body["id"], code="preprocessing.scanned").exists()
    assert Batch.objects.get(id=body["id"]).status == "reviewed"


def test_valid_run_with_matching_lease_is_saved(client):
    body = customer_review(client)
    batch = Batch.objects.get(id=body["id"])
    token = _claim(body["id"])
    _, valid = services.validate_batch(_principal(batch), body["id"], body["revision"], token=token)
    assert valid is True
    assert Batch.objects.get(id=body["id"]).status == "validated"


def test_revision_change_during_run_discards_the_outcome(client):
    body = customer_review(client)
    batch = Batch.objects.get(id=body["id"])

    def bump_then_compile(current, progress=None):
        Batch.objects.filter(id=current.id).update(revision=F("revision") + 1)
        return compile_batch(current, progress=progress)

    with patch("apps.ingestion.services.compile_batch", side_effect=bump_then_compile):
        with pytest.raises(services.Conflict):
            services.validate_batch(_principal(batch), body["id"], body["revision"])
    assert Batch.objects.get(id=body["id"]).status == "reviewed"


def test_mapping_reset_during_run_is_not_overwritten(client):
    body = customer_review(client)
    batch = Batch.objects.get(id=body["id"])
    token = _claim(body["id"])

    def reset_then_compile(current, progress=None):
        # A forced mapping reset takes the lease and clears the review without changing the revision.
        Batch.objects.filter(id=current.id).update(status="mapping", active_operation_id=uuid.uuid4(), active_stage="mapping")
        return compile_batch(current, progress=progress)

    with patch("apps.ingestion.services.compile_batch", side_effect=reset_then_compile):
        with pytest.raises(services.Conflict):
            services.validate_batch(_principal(batch), body["id"], body["revision"], token=token)
    assert Batch.objects.get(id=body["id"]).status == "mapping"
