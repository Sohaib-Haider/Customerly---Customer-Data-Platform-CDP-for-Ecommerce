"""Stop mapping holds until Resume; the running worker stops at its next checkpoint."""
from copy import deepcopy
from unittest.mock import Mock, patch

import pytest

from apps.ingestion.models import BatchJob, UploadFile
from apps.ingestion import services
from apps.ingestion.authentication import IngestionPrincipal
from .test_ingestion import client, canonical_tables, mapped  # noqa: F401 (fixtures)
from .test_run_state import pending_document, set_mapping_state


def _running_job(batch):
    return BatchJob.objects.create(batch=batch, store_id=batch.store_id, requested_by=batch.uploaded_by,
                                   kind="map", payload={"revision": batch.revision}, status="running",
                                   lease_token=batch.active_operation_id)


def test_stop_releases_lease_marks_job_and_blocks_auto_resume(client):
    from apps.ingestion.background import resume_interrupted
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    batch = set_mapping_state(body, lease=True)
    job = _running_job(batch)
    url = f"/api/ingestion/batches/{body['id']}"

    response = client.post(f"{url}/stop-mapping/", {}, format='json')
    assert response.status_code == 200, response.data
    assert response.data['activity']['stopped'] is True
    assert response.data['activity']['run_state'] == 'interrupted'
    job.refresh_from_db()
    assert job.status == 'stopped' and job.lease_token is None
    batch.refresh_from_db()
    assert batch.active_operation_id is None
    assert 'mapping.stopped' in batch.events.values_list('code', flat=True)
    assert resume_interrupted() == 0  # nothing restarts on its own

    again = client.post(f"{url}/stop-mapping/", {}, format='json')
    assert again.status_code == 409


def test_resume_continues_saved_progress(client):
    from apps.ingestion.background import work_once
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    batch = set_mapping_state(body, lease=True)
    _running_job(batch)
    url = f"/api/ingestion/batches/{body['id']}"
    assert client.post(f"{url}/stop-mapping/", {}, format='json').status_code == 200

    document = UploadFile.objects.get(id=body['files'][0]['id']).document
    finished = deepcopy(document)
    for row in finished['mappings']:
        if row['source_column'] == 'customer':
            row.update(target_table='customers', target_column='source_customer_id', method='exact', status='suggested')
    finished['mapping_progress'] = {'completed_columns': list(finished['source']['columns']), 'failed_columns': [],
                                    'pending_columns': [], 'active_columns': [], 'state': 'completed'}
    result = Mock(to_dict=lambda: finished, llm_info={'used': False, 'error': None}, summary=lambda: {})
    with patch('apps.ingestion.services.map_csv', return_value=result) as run:
        response = client.post(f"{url}/resume-mapping/", {}, format='json')
        assert response.status_code in (200, 202), response.data
        work_once()
    assert run.call_args.kwargs['resume_document'] == document
    detail = client.get(f"{url}/").data
    assert detail['status'] == 'mapped'
    assert detail['activity']['stopped'] is False

    assert client.post(f"{url}/resume-mapping/", {}, format='json').status_code == 409


def test_stopped_worker_cannot_save_its_next_checkpoint(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    batch = set_mapping_state(body, lease=True)
    token = batch.active_operation_id
    _running_job(batch)
    assert client.post(f"/api/ingestion/batches/{body['id']}/stop-mapping/", {}, format='json').status_code == 200
    file = UploadFile.objects.get(id=body['files'][0]['id'])
    with pytest.raises(services.Conflict):
        services.mapping_checkpoint(IngestionPrincipal(batch.store_id, batch.uploaded_by), body['id'], file, token, pending_document(file.document))


def test_stop_without_mapping_running_is_refused(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    response = client.post(f"/api/ingestion/batches/{body['id']}/stop-mapping/", {}, format='json')
    assert response.status_code == 409
