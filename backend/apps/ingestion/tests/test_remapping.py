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
