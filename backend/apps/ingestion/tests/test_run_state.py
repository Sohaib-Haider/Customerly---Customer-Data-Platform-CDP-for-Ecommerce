from copy import deepcopy
from datetime import timedelta
from unittest.mock import Mock, patch
import uuid

from django.utils import timezone

from apps.ingestion.models import Batch, UploadFile
from .test_ingestion import client, canonical_tables, mapped


def pending_document(document):
    result = deepcopy(document)
    for row in result['mappings']:
        if row['source_column'] == 'customer':
            row.update(target_table=None, target_column=None, method='none', status='needs_review',
                       review_note='pending: not attempted', ai_attempts=0, ai_outcome='not_run')
    result['mapping_progress'] = {
        'completed_columns': [name for name in result['source']['columns'] if name != 'customer'],
        'failed_columns': [], 'pending_columns': ['customer'], 'active_columns': [], 'state': 'interrupted'}
    return result


def set_mapping_state(body, *, document=None, file_status='mapping_failed', status='mapping', lease=False):
    file = body['files'][0]
    UploadFile.objects.filter(id=file['id']).update(
        document=document or pending_document(file['document']), status=file_status)
    batch = Batch.objects.get(id=body['id'])
    batch.status = status
    if lease:
        batch.active_operation_id = uuid.uuid4()
        batch.active_stage = 'mapping'
        batch.operation_started_at = timezone.now()
    batch.save()
    return Batch.objects.get(id=body['id'])


def test_stale_mapping_heartbeat_reconciles_to_interrupted(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    document = pending_document(body['files'][0]['document'])
    document['mapping_progress'].update(pending_columns=[], active_columns=['customer'], state='running')
    batch = set_mapping_state(body, document=document, lease=True)
    old = timezone.now() - timedelta(minutes=10)
    Batch.objects.filter(id=batch.id).update(operation_started_at=old)
    batch.events.update(occurred_at=old)

    response = client.get(f"/api/ingestion/batches/{body['id']}/")
    assert response.status_code == 200, response.data
    activity = response.data['activity']
    assert activity['run_state'] == 'interrupted'
    assert activity['counts'] == {'pending': 1, 'running': 0, 'completed': 1, 'failed': 0}
    batch.refresh_from_db()
    assert batch.active_operation_id is None and batch.active_stage == ''
    file = UploadFile.objects.get(id=body['files'][0]['id'])
    assert file.status == 'mapping_failed'
    assert file.document['mapping_progress']['pending_columns'] == ['customer']
    assert file.document['mapping_progress']['active_columns'] == []
    assert file.document['mapping_progress']['state'] == 'interrupted'
    assert next(row for row in file.document['mappings'] if row['source_column'] == 'customer')['ai_outcome'] == 'not_run'
    assert 'mapping.interrupted' in batch.events.values_list('code', flat=True)


def test_resume_mapping_processes_only_pending_files(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n'),
                           ('two.csv', 'customer,email\n002,b@example.com\n')])
    first, second = ({file['name']: file for file in body['files']}[name] for name in ('one.csv', 'two.csv'))
    document = pending_document(second['document'])
    UploadFile.objects.filter(id=second['id']).update(document=document, status='mapping_failed')
    batch = Batch.objects.get(id=body['id'])
    batch.status = 'mapping'
    batch.save()

    finished = deepcopy(document)
    for row in finished['mappings']:
        if row['source_column'] == 'customer':
            row.update(target_table='customers', target_column='source_customer_id', method='exact', status='suggested')
    finished['mapping_progress'] = {
        'completed_columns': list(finished['source']['columns']), 'failed_columns': [],
        'pending_columns': [], 'active_columns': [], 'state': 'completed'}
    result = Mock(to_dict=lambda: finished, llm_info={'used': False, 'error': None}, summary=lambda: {})
    with patch('apps.ingestion.services.map_csv', return_value=result) as run:
        response = client.post(f"/api/ingestion/batches/{body['id']}/resume-mapping/",
                               {'revision': body['revision']}, format='json')

    assert response.status_code == 200, response.data
    assert run.call_count == 1
    assert run.call_args.kwargs['use_llm'] is True
    assert run.call_args.kwargs['resume_document'] == document
    updated = {file['name']: file for file in response.data['files']}
    assert updated['one.csv']['document'] == first['document']
    assert updated['two.csv']['status'] == 'mapped'
    assert response.data['status'] == 'mapped'
    assert response.data['activity']['run_state'] == 'finished'
    assert response.data['activity']['counts']['pending'] == 0


def test_resume_rejects_running_and_finished_runs(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    finished_url = f"/api/ingestion/batches/{body['id']}/resume-mapping/"
    finished = client.post(finished_url, {'revision': body['revision']}, format='json')
    assert finished.status_code == 409
    assert 'nothing to resume' in str(finished.data['detail'])

    batch = Batch.objects.get(id=body['id'])
    batch.active_operation_id = uuid.uuid4()
    batch.active_stage = 'mapping'
    batch.operation_started_at = timezone.now()
    batch.save()
    running = client.post(finished_url, {'revision': body['revision']}, format='json')
    assert running.status_code == 409
    assert 'Wait for mapping to finish' in str(running.data['detail'])


def test_remap_inspect_and_column_retry_respect_heartbeat_state(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    file = body['files'][0]
    url = f"/api/ingestion/batches/{body['id']}"
    files = [{'file_id': file['id'], 'columns': ['email']}]

    batch = Batch.objects.get(id=body['id'])
    batch.active_operation_id = uuid.uuid4()
    batch.active_stage = 'mapping'
    batch.operation_started_at = timezone.now()
    batch.save()
    running = client.post(f"{url}/remap/", {'revision': body['revision'], 'failed_only': False,
                                            'files': files}, format='json')
    assert running.status_code == 409
    assert 'Wait for mapping to finish' in str(running.data['detail'])
    inspect_running = client.post(f"{url}/inspect/", {'revision': body['revision']}, format='json')
    assert inspect_running.status_code == 409
    assert 'Wait for mapping to finish' in str(inspect_running.data['detail'])

    Batch.objects.filter(id=body['id']).update(
        status='mapping', active_operation_id=None, active_stage='', operation_started_at=None)
    UploadFile.objects.filter(id=file['id']).update(status='mapping')
    interrupted = client.post(f"{url}/remap/", {'revision': body['revision'], 'failed_only': False,
                                                'files': files}, format='json')
    assert interrupted.status_code == 409
    assert 'Resume mapping first' in str(interrupted.data['detail'])
    inspect_interrupted = client.post(f"{url}/inspect/", {'revision': body['revision']}, format='json')
    assert inspect_interrupted.status_code == 409
    assert 'Resume mapping first' in str(inspect_interrupted.data['detail'])
    column = client.post(f"{url}/retry-column/", {'file_id': file['id'], 'column': 'email'}, format='json')
    assert column.status_code == 409
    assert str(column.data['detail']) == 'Resume mapping first.'


def test_remap_requires_failed_columns_for_failed_only(client):
    body = mapped(client, [('one.csv', 'email\na@example.com\n')])
    response = client.post(f"/api/ingestion/batches/{body['id']}/remap/", {
        'revision': body['revision'], 'failed_only': True,
        'files': [{'file_id': body['files'][0]['id'], 'columns': ['email']}],
    }, format='json')
    assert response.status_code == 409
    assert str(response.data['detail']) == 'No failed files right now.'


def test_reset_force_cancels_an_active_mapping_run(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    file = body['files'][0]
    batch = Batch.objects.get(id=body['id'])
    batch.active_operation_id = uuid.uuid4()
    batch.active_stage = 'mapping'
    batch.operation_started_at = timezone.now()
    batch.save()
    fresh = deepcopy(file['document'])
    result = Mock(to_dict=lambda: fresh, llm_info={'used': False, 'error': None}, summary=lambda: {})
    with patch('apps.ingestion.services.map_csv', return_value=result) as run:
        response = client.post(f"/api/ingestion/batches/{body['id']}/map/", {
            'revision': body['revision'], 'use_llm': False, 'restart': True}, format='json')

    assert response.status_code == 200, response.data
    assert run.call_count == 1
    assert response.data['activity']['run_state'] == 'finished'
    assert response.data['activity']['operation_id'] is None
    batch.refresh_from_db()
    assert 'operation.cancelled' in batch.events.values_list('code', flat=True)
    assert 'mapping.reset' in batch.events.values_list('code', flat=True)
