from unittest.mock import patch
from django.db import connection
from .test_ingestion import client, canonical_tables, customer_review, source, review


def test_preprocessing_scans_selected_inputs_first(client):
    from .test_ingestion import validate
    body = customer_review(client, content='customer,email,extra\n001,  one@example.com  ,  untouched  \n001,one@example.com,  untouched  \n002, ,  untouched  \n')
    response = validate(client, body)
    assert response.status_code == 200, response.data
    scan = response.data['report']['scan']
    assert scan['totals']['missing_cells'] == 1
    assert scan['totals']['whitespace_cells'] == 2
    assert scan['totals']['duplicate_rows'] == 1
    assert set(scan['files'][0]['columns']) == {'customer', 'email'}
    assert 'one@example.com' not in str(scan)
    summary = response.data['report']['summary']
    assert summary['rows_in'] == 3 and summary['rows_out'] == 2 and summary['duplicates_removed'] == 1
    assert summary['trimmed_cells'] == 2 and summary['blank_cells'] == 1
    assert summary['completeness_before'] < 1 and 'seconds' in summary


def test_inspect_endpoint_is_gone(client):
    body = customer_review(client)
    response = client.post(f"/api/ingestion/batches/{body['id']}/inspect/", {'revision': body['revision']}, format='json')
    assert response.status_code == 404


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


def _occurrence_rows(identity):
    from types import SimpleNamespace
    from apps.ingestion import compiler
    rows = [{'line': 'l1', 'qty': '2'}, {'line': 'l1', 'qty': '2'}, {'line': 'l2', 'qty': '2'}]
    assignments = {('order_items', 'quantity'): {'sources': ['qty'], 'operation': 'value'}}
    decisions = {'identity_columns': {'order_items': ['line']}} if identity else {}
    with patch.object(compiler, 'read_file', return_value=[dict(row) for row in rows]):
        return compiler.clean_rows(SimpleNamespace(), decisions, assignments, {'line', 'qty'})


def test_occurrence_rows_are_deduplicated_only_by_identity():
    retained, report = _occurrence_rows(identity=True)
    assert len(retained) == 2 and report['removed_duplicate_rows'] == 1 and report['duplicate_rule'] == 'identity'


def test_occurrence_rows_without_identity_are_kept_and_reported():
    retained, report = _occurrence_rows(identity=False)
    assert len(retained) == 3 and report['removed_duplicate_rows'] == 0 and report['possible_duplicates_kept'] == 1
