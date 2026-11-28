from unittest.mock import patch

from django.db import connection

from apps.mapping.mapper import map_csv
from .test_ingestion import client, canonical_tables, source, create


def test_each_file_is_visible_before_next_mapper_call(client):
    body = create(client, source(client), [(f'{i}.csv', f'customer,email\n{i},a{i}@example.com\n') for i in range(3)]).json()
    calls = 0

    def observe(*args, **kwargs):
        nonlocal calls
        assert not connection.in_atomic_block, 'Network/model work must not hold a database transaction'
        page = client.get(f"/api/ingestion/batches/{body['id']}/").json()
        assert sum(file['status'] == 'mapped' for file in page['files']) == calls
        assert sum(file['status'] == 'mapping' for file in page['files']) == 1
        events = client.get(f"/api/ingestion/batches/{body['id']}/events/").json()['results']
        assert sum(event['code'] == 'mapping.file_completed' for event in events) == calls
        calls += 1
        return map_csv(*args, **kwargs)

    with patch('apps.ingestion.services.map_csv', side_effect=observe):
        response = client.post(f"/api/ingestion/batches/{body['id']}/map/", {'revision': 0, 'use_llm': False}, format='json')
    assert response.status_code == 200 and response.data['status'] == 'mapped'
    assert calls == 3


def test_failed_file_does_not_rollback_completed_files_and_resume_skips_them(client):
    body = create(client, source(client), [(f'{i}.csv', f'customer\n{i}\n') for i in range(3)]).json()
    calls = 0

    def fail_second(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise RuntimeError('test failure')
        return map_csv(*args, **kwargs)

    url = f"/api/ingestion/batches/{body['id']}/map/"
    with patch('apps.ingestion.services.map_csv', side_effect=fail_second):
        response = client.post(url, {'revision': 0, 'use_llm': False}, format='json')
    assert calls == 3 and response.data['status'] == 'mapping_failed'
    assert sum(file['status'] == 'mapped' for file in response.data['files']) == 2
    assert response.data['activity']['stage'] is None
    with patch('apps.ingestion.services.map_csv', wraps=map_csv) as retry:
        finished = client.post(url, {'revision': response.data['revision'], 'use_llm': False}, format='json')
    assert retry.call_count == 1
    assert finished.data['status'] == 'mapped'
