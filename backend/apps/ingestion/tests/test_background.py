"""Queued server-side jobs: start returns at once, a worker runs it, restarts resume."""
from datetime import timedelta
from unittest.mock import patch

from django.test import override_settings
from django.utils import timezone

from apps.ingestion.background import claim, work_once
from apps.ingestion.models import Batch, BatchJob
from .test_ingestion import client, canonical_tables, mapped  # noqa: F401  (fixtures)


import pytest


@pytest.fixture
def queued_mode():
    """Mapping in upload() runs inline; requests in the test body are queued."""
    yield


def upload(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    queued = override_settings(INGESTION_JOBS_INLINE=False)
    queued.enable()
    _ACTIVE.append(queued)
    return body


_ACTIVE = []


@pytest.fixture(autouse=True)
def _restore_inline():
    yield
    while _ACTIVE:
        _ACTIVE.pop().disable()


def test_start_returns_immediately_and_worker_runs_it(client, queued_mode):
    body = upload(client)
    url = f"/api/ingestion/batches/{body['id']}"
    response = client.post(f"{url}/map/", {'revision': body['revision'], 'restart': True}, format='json')
    assert response.status_code == 202
    assert response.data['job']['status'] == 'queued'
    assert response.data['activity']['run_state'] == 'running'

    # A second click returns the same job instead of starting another.
    again = client.post(f"{url}/map/", {'revision': body['revision'], 'restart': True}, format='json')
    assert again.status_code == 202 and again.data['job']['id'] == response.data['job']['id']
    # A different action waits for it.
    other = client.post(f"{url}/validate/", {'revision': body['revision']}, format='json')
    assert other.status_code == 409

    assert work_once() is True
    job = BatchJob.objects.get(id=response.data['job']['id'])
    assert job.status == 'completed' and job.attempts == 1
    status = client.get(f"{url}/status/").data
    assert status['activity']['job']['status'] == 'completed'
    assert status['activity']['run_state'] == 'finished'


def test_failed_job_keeps_a_short_reason(client, queued_mode):
    body = upload(client)
    url = f"/api/ingestion/batches/{body['id']}"
    response = client.post(f"{url}/process/", {'revision': body['revision']}, format='json')
    assert response.status_code == 202
    assert work_once() is True
    job = BatchJob.objects.get(id=response.data['job']['id'])
    assert job.status == 'failed'
    assert job.error and 'Traceback' not in job.error
    assert client.get(f"{url}/status/").data['activity']['job']['error'] == job.error


def test_expired_lease_is_reclaimed_after_a_restart(client, queued_mode):
    body = upload(client)
    url = f"/api/ingestion/batches/{body['id']}"
    client.post(f"{url}/map/", {'revision': body['revision'], 'restart': True}, format='json')
    job, token = claim()
    assert token is not None and job.status == 'running'
    # The worker "dies": nothing renews the lease and the batch keeps its operation.
    Batch.objects.filter(id=body['id']).update(active_operation_id=token, active_stage='mapping',
                                                operation_started_at=timezone.now())
    assert claim() == (None, None)  # lease still valid
    BatchJob.objects.filter(id=job.id).update(lease_until=timezone.now() - timedelta(seconds=1))

    assert work_once() is True
    job.refresh_from_db()
    assert job.status == 'completed' and job.attempts == 2
    assert Batch.objects.get(id=body['id']).active_operation_id is None


def test_job_stops_after_three_attempts(client, queued_mode):
    body = upload(client)
    queued = client.post(f"/api/ingestion/batches/{body['id']}/map/", {'revision': body['revision']}, format='json')
    job_id = queued.data['job']['id']
    BatchJob.objects.filter(id=job_id).update(status='running', attempts=3,
                                              lease_until=timezone.now() - timedelta(seconds=1))
    with patch('apps.ingestion.background.execute') as execute:
        assert work_once() is True
    execute.assert_not_called()
    assert BatchJob.objects.get(id=job_id).status == 'failed'


def test_old_prediction_statuses_are_settled_by_migration(client):
    from importlib import import_module
    from django.apps import apps as global_apps
    body = mapped(client, [("one.csv", "customer\n001\n")])
    Batch.objects.filter(id=body["id"]).update(status="segments_pending")
    import_module("apps.ingestion.migrations.0005_settle_segment_statuses").settle(global_apps, None)
    assert Batch.objects.get(id=body["id"]).status == "completed"
