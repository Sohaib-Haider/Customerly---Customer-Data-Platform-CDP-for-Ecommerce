from unittest.mock import patch
from django.db import connection
from .test_ingestion import client, canonical_tables, customer_review, source, review


def test_issue_scan_counts_selected_inputs_without_cleaning_or_importing(client):
    body = customer_review(client, content='customer,email,extra\n001,  one@example.com  ,  untouched  \n001,one@example.com,  untouched  \n002, ,  untouched  \n')
    with connection.cursor() as cursor:
        cursor.execute('SELECT COUNT(*) FROM customers')
        before = cursor.fetchone()[0]
    with patch('apps.ingestion.compiler.run_pipeline', side_effect=AssertionError('Scan must not clean')):
        response = client.post(f"/api/ingestion/batches/{body['id']}/inspect/",
            {'revision': body['revision']}, format='json')
    assert response.status_code == 200, response.data
    assert response.data['status'] == 'reviewed'
    preview = response.data['report']['issue_preview']
    assert preview['totals']['missing_cells'] == 1
    assert preview['totals']['whitespace_cells'] == 2
    assert preview['totals']['duplicate_rows'] == 1
    assert preview['totals']['duplicate_rows_to_remove'] == 0
    assert set(preview['files'][0]['columns']) == {'customer', 'email'}
    assert 'one@example.com' not in str(preview)
    with connection.cursor() as cursor:
        cursor.execute('SELECT COUNT(*) FROM customers')
        assert cursor.fetchone()[0] == before
    reloaded = client.get(f"/api/ingestion/batches/{body['id']}/")
    assert reloaded.data['report']['issue_preview'] == preview


def test_scan_respects_duplicate_setting_and_rejects_stale_review(client):
    body = customer_review(client, content='customer,email,extra\n001,a@example.com,x\n001,a@example.com,x\n')
    updated = review(client, body, {'customers.csv': [('customer', 'customers', 'source_customer_id'), ('email', 'customers', 'email')]},
        deduplicate=True)
    url = f"/api/ingestion/batches/{body['id']}/inspect/"
    assert client.post(url, {'revision': body['revision']}, format='json').status_code == 409
    response = client.post(url, {'revision': updated['revision']}, format='json')
    assert response.status_code == 200, response.data
    assert response.data['report']['issue_preview']['totals']['duplicate_rows_to_remove'] == 1


def test_saved_cleaning_report_contains_real_before_and_after_counts(client):
    from .test_ingestion import validate, process
    body = customer_review(client, content='customer,email,extra\n001,  a@example.com  ,x\n001,a@example.com,x\n002,,x\n')
    body = review(client, body, {'customers.csv': [('customer', 'customers', 'source_customer_id'), ('email', 'customers', 'email')]}, deduplicate=True)
    assert validate(client, body).status_code == 200
    saved = process(client, body)
    assert saved.status_code == 200, saved.data
    report = saved.data['report']['files'][body['files'][0]['id']]
    assert report['issues_before'] == {'missing_cells': 1, 'whitespace_cells': 1, 'duplicate_rows': 1}
    assert report['issues_after'] == {'missing_cells': 1, 'whitespace_cells': 0, 'duplicate_rows': 0}


def test_batch_history_can_be_filtered_by_owned_source(client):
    from .test_ingestion import mapped
    first = customer_review(client)
    second_source = source(client, namespace='other')
    second = mapped(client, [('input.csv', 'customer\n003\n')], key='other-upload', source_id=second_source)
    response = client.get('/api/ingestion/batches/', {'source_id': second_source})
    assert response.status_code == 200
    assert response.data['count'] == 1
    assert str(response.data['results'][0]['id']) == second['id']
