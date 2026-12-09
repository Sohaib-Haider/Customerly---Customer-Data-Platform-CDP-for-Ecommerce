"""One mapping truth: Resume, Save/Check issues and polling must always agree."""
from copy import deepcopy
from datetime import timedelta
from unittest.mock import Mock, patch
import uuid

from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from apps.ingestion.models import Batch, UploadFile
from apps.ingestion import services
from .test_ingestion import client, canonical_tables, mapped, review, token, OTHER_STORE, OTHER_USER
from .test_run_state import pending_document


def leftover_in_settled_file(client, *, keep_target=False):
    """Reproduce the stuck state: batch and file say mapped, the document still queues a column."""
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    file = body['files'][0]
    document = pending_document(file['document'])
    if keep_target:
        for row in document['mappings']:
            if row['source_column'] == 'customer':
                row.update(target_table='customers', target_column='source_customer_id', method='exact', status='suggested')
    UploadFile.objects.filter(id=file['id']).update(document=document, status='mapped')
    Batch.objects.filter(id=body['id']).update(status='mapped')
    return body, file


def test_leftover_queue_in_mapped_file_is_settled_and_unblocks_review(client):
    body, file = leftover_in_settled_file(client)

    detail = client.get(f"/api/ingestion/batches/{body['id']}/")
    assert detail.status_code == 200, detail.data
    activity = detail.data['activity']
    assert activity['run_state'] == 'finished'
    assert activity['resumable'] is False
    assert activity['counts']['pending'] == 0 and activity['counts']['failed'] == 1
    stored = UploadFile.objects.get(id=file['id']).document
    assert stored['mapping_progress']['pending_columns'] == []
    row = next(item for item in stored['mappings'] if item['source_column'] == 'customer')
    assert row['ai_outcome'] == 'request_failed' and row['review_note'].startswith('llm_error:')
    assert 'mapping.repaired' in Batch.objects.get(id=body['id']).events.values_list('code', flat=True)

    from apps.ingestion.background import resume_interrupted
    assert resume_interrupted() == 0  # nothing left to continue

    # Save is available again.
    reviewed = review(client, detail.data, {'one.csv': [('email', 'customers', 'email')]})
    assert reviewed['status'] == 'reviewed'


def test_settled_leftover_column_is_accepted_by_retry_failed(client):
    body, file = leftover_in_settled_file(client)
    detail = client.get(f"/api/ingestion/batches/{body['id']}/").data
    fresh = deepcopy(UploadFile.objects.get(id=file['id']).document)
    for row in fresh['mappings']:
        if row['source_column'] == 'customer':
            row.update(target_table='customers', target_column='source_customer_id', method='llm',
                       status='suggested', confidence=0.97, ai_attempts=1, ai_outcome='mapped', review_note='')
    fresh['llm'] = {'used': True, 'error': None}
    with patch('apps.ingestion.remapping.map_csv', return_value=Mock(to_dict=lambda: fresh)) as run:
        response = client.post(f"/api/ingestion/batches/{body['id']}/remap/", {
            'revision': detail['revision'], 'failed_only': True,
            'files': [{'file_id': file['id'], 'columns': ['customer', 'email']}]}, format='json')
    assert response.status_code == 200, response.data
    assert run.call_args.kwargs['retry_columns'] == ['customer']
    assert response.data['status'] == 'mapped'
    assert response.data['activity']['run_state'] == 'finished'


def test_leftover_column_with_a_target_keeps_it(client):
    body, file = leftover_in_settled_file(client, keep_target=True)
    detail = client.get(f"/api/ingestion/batches/{body['id']}/").data
    assert detail['activity']['run_state'] == 'finished'
    assert detail['activity']['counts']['failed'] == 0
    row = next(item for item in UploadFile.objects.get(id=file['id']).document['mappings']
               if item['source_column'] == 'customer')
    assert row['target_column'] == 'source_customer_id'


def test_dead_lease_marks_batch_unfinished_and_resume_completes(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    file = body['files'][0]
    document = pending_document(file['document'])
    UploadFile.objects.filter(id=file['id']).update(document=document, status='mapping')
    old = timezone.now() - timedelta(minutes=10)
    # Batch status already claims "mapped" (the old retry flow did this before its AI calls).
    Batch.objects.filter(id=body['id']).update(status='mapped', active_operation_id=uuid.uuid4(),
                                                active_stage='mapping', operation_started_at=old)
    Batch.objects.get(id=body['id']).events.update(occurred_at=old)

    detail = client.get(f"/api/ingestion/batches/{body['id']}/").data
    assert detail['status'] == 'mapping_failed'
    assert detail['activity']['run_state'] == 'interrupted' and detail['activity']['resumable'] is True

    finished = deepcopy(document)
    for row in finished['mappings']:
        if row['source_column'] == 'customer':
            row.update(target_table='customers', target_column='source_customer_id', method='exact', status='suggested')
    finished['mapping_progress'] = {'completed_columns': list(finished['source']['columns']), 'failed_columns': [],
                                    'pending_columns': [], 'active_columns': [], 'state': 'completed'}
    result = Mock(to_dict=lambda: finished, llm_info={'used': False, 'error': None}, summary=lambda: {})
    from apps.ingestion.background import resume_interrupted, work_once
    with patch('apps.ingestion.services.map_csv', return_value=result):
        assert resume_interrupted() == 1
        assert work_once() is True
    resumed = client.get(f"/api/ingestion/batches/{body['id']}/").data
    assert resumed['status'] == 'mapped'
    assert resumed['activity']['run_state'] == 'finished'
    assert resumed['activity']['resumable'] is False


def test_retry_crash_restores_settled_document(client):
    body = mapped(client, [('one.csv', 'customer,email,Mystery\n001,a@example.com,123\n')])
    file = body['files'][0]
    original = file['document']

    def crash(*args, progress_callback=None, **kwargs):
        checkpoint = deepcopy(original)
        checkpoint['mapping_progress'] = {'completed_columns': [], 'failed_columns': [],
                                          'pending_columns': [], 'active_columns': ['Mystery'], 'state': 'running'}
        progress_callback(checkpoint)
        raise RuntimeError('worker died')

    with patch('apps.ingestion.remapping.map_csv', side_effect=crash):
        response = client.post(f"/api/ingestion/batches/{body['id']}/remap/", {
            'revision': body['revision'], 'files': [{'file_id': file['id'], 'columns': ['Mystery']}]}, format='json')
    assert response.status_code == 200, response.data
    progress = response.data['files'][0]['document']['mapping_progress']
    assert progress['pending_columns'] == [] and progress['active_columns'] == []
    assert response.data['status'] == 'mapped'
    assert response.data['activity']['run_state'] == 'finished'
    assert 'previous mappings were kept' in response.data['files'][0]['document']['llm']['error']


def test_status_endpoint_is_small_and_store_scoped(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    response = client.get(f"/api/ingestion/batches/{body['id']}/status/")
    assert response.status_code == 200, response.data
    data = response.data
    assert set(data) == {'id', 'source_id', 'status', 'revision', 'created_at', 'updated_at',
                         'activity', 'files', 'segmentation'}
    assert set(data['files'][0]) == {'id', 'name', 'status'}
    assert data['activity']['run_state'] == 'finished' and data['activity']['resumable'] is False
    assert data['activity']['latest_event_id'] is not None
    assert data['segmentation'] == {'pending': 0, 'completed': 0, 'failed': 0, 'superseded': 0}
    detail = client.get(f"/api/ingestion/batches/{body['id']}/").data
    assert detail['activity'] == data['activity']
    assert len(response.content) < len(client.get(f"/api/ingestion/batches/{body['id']}/").content)

    client.credentials(HTTP_AUTHORIZATION='Bearer ' + token(OTHER_STORE, OTHER_USER))
    assert client.get(f"/api/ingestion/batches/{body['id']}/status/").status_code == 404


def test_detail_query_budget(client):
    body = mapped(client, [('one.csv', 'customer\n001\n'), ('two.csv', 'email\na@example.com\n'),
                           ('three.csv', 'customer,email\n002,b@example.com\n')])
    batch = Batch.objects.get(id=body['id'])
    with CaptureQueriesContext(connection) as captured:
        services.batch_detail(batch)
    # files, latest event, job counts; independent of the number of files.
    assert len(captured.captured_queries) <= 4, [item['sql'] for item in captured.captured_queries]


def failed_column_batch(client):
    body = mapped(client, [('one.csv', 'email,Activity ID\na@example.com,1\n')])
    file = UploadFile.objects.get(id=body['files'][0]['id'])
    document = deepcopy(file.document)
    for row in document['mappings']:
        if row['source_column'] == 'Activity ID':
            row.update(target_table=None, target_column=None, ai_outcome='request_failed', ai_attempts=3,
                       review_note='llm_error: 503 UNAVAILABLE')
    file.document = document
    file.save(update_fields=['document'])
    return Batch.objects.get(id=body['id']), file


def test_failed_column_without_a_decision_still_counts_as_failed(client):
    batch, _ = failed_column_batch(client)
    assert services.mapping_counts(batch)['failed'] == 1


def test_failed_column_saved_as_skip_no_longer_blocks(client):
    batch, file = failed_column_batch(client)
    batch.review = {'files': [{'file_id': str(file.id), 'reject': ['Activity ID'], 'set_targets': []}]}
    batch.save(update_fields=['review'])
    assert services.mapping_counts(batch)['failed'] == 0


def test_failed_column_mapped_by_hand_no_longer_blocks(client):
    batch, file = failed_column_batch(client)
    batch.review = {'files': [{'file_id': str(file.id), 'reject': [], 'set_targets': [
        {'source_column': 'Activity ID', 'target_table': 'events', 'target_column': 'source_event_id'}]}]}
    batch.save(update_fields=['review'])
    assert services.mapping_counts(batch)['failed'] == 0
