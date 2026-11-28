from copy import deepcopy
from unittest.mock import Mock, patch
import uuid

from .test_ingestion import client, canonical_tables, mapped, review


def test_scoped_mapper_calls_llm_only_for_requested_column(tmp_path):
    from apps.mapping.mapper import map_csv
    from apps.mapping.llm import LLMOutcome, LLMSuggestion
    path = tmp_path / 'customers.csv'
    path.write_text('Customer ID,email,Mystery\n001,a@example.com,123\n', encoding='utf-8')
    ai = Mock(model='fake-test-model')
    ai.suggest.return_value = LLMOutcome(suggestions=[LLMSuggestion('email', 'customers', 'email', 0.99, 'Email address')])
    result = map_csv(path, llm_client=ai, retry_columns=['email'])
    ai.suggest.assert_called_once()
    assert [column.source_column for column in ai.suggest.call_args.args[0]] == ['email']
    assert next(row for row in result.mappings if row.source_column == 'email').method == 'llm'


def test_retry_one_column_preserves_other_files_and_saved_review(client):
    body = mapped(client, [('one.csv', 'customer,email,Mystery\n001,a@example.com,123\n'),
                           ('two.csv', 'customer,email\n002,b@example.com\n')])
    body = review(client, body, {name: [('customer', 'customers', 'source_customer_id')]
                                  for name in ('one.csv', 'two.csv')})
    first = next(file for file in body['files'] if file['name'] == 'one.csv')
    other = next(file for file in body['files'] if file['name'] == 'two.csv')
    fresh = deepcopy(first['document'])
    for row in fresh['mappings']:
        if row['source_column'] == 'Mystery':
            row.update(target_table='customers', target_column='phone_number', method='llm', status='suggested', confidence=0.99)
    fresh['llm'] = {'used': True, 'error': None}
    with patch('apps.ingestion.remapping.map_csv', return_value=Mock(to_dict=lambda: fresh)) as run:
        response = client.post(f"/api/ingestion/batches/{body['id']}/remap/", {'revision': body['revision'],
            'files': [{'file_id': first['id'], 'columns': ['Mystery']}]}, format='json')
    assert response.status_code == 200, response.data
    assert run.call_args.kwargs['retry_columns'] == ['Mystery']
    updated = next(file for file in response.data['files'] if file['id'] == first['id'])
    assert next(row for row in updated['document']['mappings'] if row['source_column'] == 'Mystery')['target_column'] == 'phone_number'
    assert next(file for file in response.data['files'] if file['id'] == other['id'])['document'] == other['document']
    assert response.data['review'] == body['review']
    assert response.data['revision'] == body['revision'] + 1


def test_retry_rejects_unknown_files_fields_and_protected_approvals(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    file = body['files'][0]
    url = f"/api/ingestion/batches/{body['id']}/remap/"
    for file_id, columns in ((str(uuid.uuid4()), ['email']), (file['id'], ['nonexistent'])):
        result = client.post(url, {'revision': body['revision'], 'files': [{'file_id': file_id, 'columns': columns}]}, format='json')
        assert result.status_code == 400
    body = review(client, body, {'one.csv': [('email', 'customers', 'email')]})
    with patch('apps.ingestion.remapping.map_csv') as run:
        result = client.post(url, {'revision': body['revision'], 'files': [{'file_id': file['id'], 'columns': ['email']}]}, format='json')
        assert result.status_code == 400
        run.assert_not_called()


def test_failed_ai_retry_keeps_existing_target(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    file = body['files'][0]
    fresh = deepcopy(file['document'])
    for row in fresh['mappings']:
        if row['source_column'] == 'email':
            row.update(target_table=None, target_column=None, method='none', status='needs_review')
    fresh['llm'] = {'used': True, 'error': 'llm_error: test outage'}
    with patch('apps.ingestion.remapping.map_csv', return_value=Mock(to_dict=lambda: fresh)):
        result = client.post(f"/api/ingestion/batches/{body['id']}/remap/", {'revision': body['revision'],
            'files': [{'file_id': file['id'], 'columns': ['email']}]}, format='json')
    assert result.status_code == 200, result.data
    assert next(row for row in result.data['files'][0]['document']['mappings'] if row['source_column'] == 'email')['target_column'] == 'email'
    assert result.data['files'][0]['document']['llm']['error']


def test_independent_column_retry_does_not_change_active_batch_or_documents(client):
    from apps.ingestion.models import Batch
    body = mapped(client, [('one.csv', 'customer,email,Mystery\n001,a@example.com,123\n')])
    file = body['files'][0]
    batch = Batch.objects.get(id=body['id'])
    batch.active_operation_id = uuid.uuid4()
    batch.active_stage = 'mapping'
    batch.save()
    operation_id = batch.active_operation_id
    fresh = deepcopy(file['document'])
    fresh['llm'] = {'used': True, 'error': None}
    with patch('apps.mapping.mapper.map_csv', return_value=Mock(to_dict=lambda: fresh)) as run, \
         patch('apps.mapping.llm.GeminiColumnClient') as ai:
        result = client.post(f"/api/ingestion/batches/{body['id']}/retry-column/",
            {'file_id': file['id'], 'column': 'Mystery'}, format='json')
    assert result.status_code == 200, result.data
    assert result.data['mapping']['source_column'] == 'Mystery'
    assert run.call_args.kwargs['retry_columns'] == ['Mystery']
    ai.assert_called_once_with(manual_retry=True)
    batch.refresh_from_db()
    assert batch.active_operation_id == operation_id
    assert batch.revision == body['revision']
    assert batch.files.get(id=file['id']).document == file['document']


def test_independent_column_retry_rejects_unknown_column(client):
    body = mapped(client, [('one.csv', 'customer,email\n001,a@example.com\n')])
    with patch('apps.mapping.mapper.map_csv') as run:
        result = client.post(f"/api/ingestion/batches/{body['id']}/retry-column/",
            {'file_id': body['files'][0]['id'], 'column': 'unknown'}, format='json')
    assert result.status_code == 400
    run.assert_not_called()


def test_failed_only_retry_filters_successes_unsupported_and_unattempted_columns(client):
    from apps.ingestion.models import UploadFile
    body = mapped(client, [('one.csv', 'customer,email,failed,unsupported,waiting\n001,a@example.com,a,b,c\n')])
    file = body['files'][0]
    document = deepcopy(file['document'])
    for row in document['mappings']:
        if row['source_column'] in {'failed', 'unsupported', 'waiting'}:
            row.update(target_table=None, target_column=None, ai_attempts=3, review_note='llm_error: unavailable')
        if row['source_column'] == 'unsupported':
            row['review_note'] = 'unsupported_schema: no target'
        if row['source_column'] == 'waiting':
            row.update(ai_attempts=0, review_note='pending: not attempted')
    UploadFile.objects.filter(id=file['id']).update(document=document)
    fresh = deepcopy(document)
    fresh['llm'] = {'used': True, 'error': None}
    with patch('apps.ingestion.remapping.map_csv', return_value=Mock(to_dict=lambda: fresh)) as run:
        result = client.post(f"/api/ingestion/batches/{body['id']}/remap/", {'revision': body['revision'],
            'failed_only': True, 'files': [{'file_id': file['id'], 'columns': ['customer', 'email', 'failed', 'unsupported', 'waiting']}]}, format='json')
    assert result.status_code == 200, result.data
    assert run.call_args.kwargs['retry_columns'] == ['failed']


def test_independent_retry_reports_provider_unavailable_as_column_outcome(client):
    from apps.mapping.llm import LLMUnavailable
    body = mapped(client, [('one.csv', 'email\na@example.com\n')])
    with patch('apps.mapping.llm.GeminiColumnClient', side_effect=LLMUnavailable('Missing key')):
        result = client.post(f"/api/ingestion/batches/{body['id']}/retry-column/",
            {'file_id': body['files'][0]['id'], 'column': 'email'}, format='json')
    assert result.status_code == 200
    assert result.data['mapping']['ai_outcome'] == 'request_failed'
    assert result.data['mapping']['ai_attempts'] == 0
