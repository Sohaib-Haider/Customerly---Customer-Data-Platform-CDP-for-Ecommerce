from unittest.mock import Mock, patch

from apps.mapping.llm import LLMOutcome, LLMSuggestion, LLMRateLimit
from .test_ingestion import client, canonical_tables, source, create


def test_exhausted_column_does_not_stop_later_groups_or_files(client):
    columns = [f'mystery{i}' for i in range(12)]
    body = create(client, source(client), [(name, ','.join(columns) + '\n' + ','.join([name] * 12) + '\n')
                                         for name in ('first.csv', 'second.csv')]).json()
    calls = []
    def suggest(pending, catalog, detection):
        name = pending[0].source_column
        calls.append(name)
        if name == 'mystery0':
            error = LLMRateLimit('HTTP 429 after 3 attempts')
            error.attempts = 3
            raise error
        return LLMOutcome([LLMSuggestion(name, 'customers', 'email', 0.95, 'test mapping')])
    ai = Mock(model='fake', suggest=suggest)
    with patch('apps.mapping.llm.make_client', return_value=ai):
        result = client.post(f"/api/ingestion/batches/{body['id']}/map/",
                             {'revision': 0, 'use_llm': True}, format='json')
    assert result.status_code == 200, result.data
    assert result.data['status'] == 'mapped'
    assert len(calls) == 24
    for file in result.data['files']:
        assert file['status'] == 'mapped'
        progress = file['document']['mapping_progress']
        assert set(progress['completed_columns']) == set(columns)
        assert progress['failed_columns'] == ['mystery0']
        assert progress['pending_columns'] == []
        assert progress['state'] == 'completed'
        assert next(row for row in file['document']['mappings'] if row['source_column'] == 'mystery0')['ai_attempts'] == 3


def test_existing_upload_can_be_found_without_reposting_files(client):
    body = create(client, source(client), [('input.csv', 'customer\n001\n')], key='saved-request').json()
    response = client.get('/api/ingestion/batches/', {'request_key': 'saved-request'})
    assert response.status_code == 200 and response.data['count'] == 1
    assert str(response.data['results'][0]['id']) == body['id']


def test_restart_clears_progress_and_review_but_reuses_original_upload(client):
    from .test_ingestion import mapped, review
    from apps.mapping.mapper import map_csv
    body = mapped(client, [('input.csv', 'customer,email\n001,a@example.com\n')])
    body = review(client, body, {'input.csv': [('customer', 'customers', 'source_customer_id')]})
    file_id, checksum = body['files'][0]['id'], body['files'][0]['sha256']
    with patch('apps.ingestion.services.map_csv', wraps=map_csv) as mapper:
        response = client.post(f"/api/ingestion/batches/{body['id']}/map/", {
            'revision': body['revision'], 'restart': True, 'use_llm': False}, format='json')
    assert response.status_code == 200, response.data
    mapper.assert_called_once()
    assert mapper.call_args.kwargs['resume_document'] is None
    assert response.data['review'] == {} and response.data['report'] == {}
    assert response.data['files'][0]['id'] == file_id and response.data['files'][0]['sha256'] == checksum
