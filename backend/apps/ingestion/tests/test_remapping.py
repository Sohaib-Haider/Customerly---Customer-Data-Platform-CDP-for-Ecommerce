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
    ai.suggest.return_value = LLMOutcome(suggestions=[LLMSuggestion('Mystery', 'customers', 'phone_number', 0.99, 'Phone')])
    result = map_csv(path, llm_client=ai, retry_columns=['Mystery'])
    ai.suggest.assert_called_once()
    assert [column.source_column for column in ai.suggest.call_args.args[0]] == ['Mystery']
    assert next(row for row in result.mappings if row.source_column == 'Mystery').method == 'llm'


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


def test_column_retry_rejected_while_mapping_is_running(client):
    from apps.ingestion.models import Batch
    from django.utils import timezone
    body = mapped(client, [('one.csv', 'customer,email,Mystery\n001,a@example.com,123\n')])
    file = body['files'][0]
    batch = Batch.objects.get(id=body['id'])
    batch.active_operation_id = uuid.uuid4()
    batch.active_stage = 'mapping'
    batch.operation_started_at = timezone.now()
    batch.save()
    operation_id = batch.active_operation_id
    with patch('apps.mapping.mapper.map_csv') as run, patch('apps.mapping.llm.GeminiColumnClient') as ai:
        result = client.post(f"/api/ingestion/batches/{body['id']}/retry-column/",
            {'file_id': file['id'], 'column': 'Mystery'}, format='json')
    assert result.status_code == 409
    run.assert_not_called()
    ai.assert_not_called()
    batch.refresh_from_db()
    assert batch.active_operation_id == operation_id
    assert batch.files.get(id=file['id']).document == file['document']


def test_column_retry_after_mapping_persists_count_and_is_never_locked(client):
    from apps.ingestion.models import UploadFile
    body = mapped(client, [('one.csv', 'customer,email,Mystery\n001,a@example.com,123\n')])
    file = body['files'][0]
    fresh = deepcopy(file['document'])
    fresh['llm'] = {'used': True, 'error': None}
    for row in fresh['mappings']:
        if row['source_column'] == 'Mystery':
            row.update(target_table='customers', target_column='phone_number', method='llm', status='suggested')
    with patch('apps.mapping.mapper.map_csv', return_value=Mock(to_dict=lambda: fresh)) as run, \
         patch('apps.mapping.llm.GeminiColumnClient') as ai:
        for attempt in range(1, 6):
            result = client.post(f"/api/ingestion/batches/{body['id']}/retry-column/",
                {'file_id': file['id'], 'column': 'Mystery'}, format='json')
            assert result.status_code == 200, result.data
            assert result.data['mapping']['retry_count'] == attempt
    assert run.call_count == 5
    assert ai.call_count == 5
    document = UploadFile.objects.get(id=file['id']).document
    assert next(row for row in document['mappings'] if row['source_column'] == 'Mystery')['retry_count'] == 5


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
    for row in document['mappings']:
        if row['source_column'] == 'customer':
            row.update(target_table='customers', target_column='source_customer_id', method='exact', ai_outcome='mapped')
        if row['source_column'] == 'unsupported':
            row.update(ai_outcome='no_schema_match')
        if row['source_column'] == 'waiting':
            row.update(ai_outcome='not_run')
        if row['source_column'] == 'failed':
            row.update(ai_outcome='request_failed')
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
    body = mapped(client, [('one.csv', 'Mystery\nx\n')])
    with patch('apps.mapping.llm.GeminiColumnClient', side_effect=LLMUnavailable('Missing key')):
        result = client.post(f"/api/ingestion/batches/{body['id']}/retry-column/",
            {'file_id': body['files'][0]['id'], 'column': 'Mystery'}, format='json')
    assert result.status_code == 200
    assert result.data['mapping']['ai_outcome'] == 'request_failed'
    assert result.data['mapping']['ai_attempts'] == 0


def test_retry_runs_name_rules_first_without_calling_ai(tmp_path):
    from apps.mapping.mapper import map_csv
    path = tmp_path / 'customers.csv'
    path.write_text('Customer ID,email\n001,a@example.com\n', encoding='utf-8')
    ai = Mock(model='fake-test-model')
    result = map_csv(path, llm_client=ai, retry_columns=['email'])
    ai.suggest.assert_not_called()
    row = next(row for row in result.mappings if row.source_column == 'email')
    assert (row.target_table, row.target_column, row.method) == ('customers', 'email', 'exact')


def test_single_column_retry_uses_name_rules_when_ai_is_unavailable(client):
    from apps.mapping.llm import LLMUnavailable
    body = mapped(client, [('one.csv', 'email\na@example.com\n')])
    with patch('apps.mapping.llm.GeminiColumnClient', side_effect=LLMUnavailable('Missing key')):
        result = client.post(f"/api/ingestion/batches/{body['id']}/retry-column/",
            {'file_id': body['files'][0]['id'], 'column': 'email'}, format='json')
    assert result.status_code == 200
    assert result.data['error'] is None
    assert result.data['mapping']['target_column'] == 'email'


def test_flag_document_collisions_marks_weaker_row_and_clears_stale_notes():
    from apps.mapping.mapper import flag_document_collisions
    document = {'mappings': [
        {'source_column': 'Offer Ref', 'target_table': 'coupon_campaigns', 'target_column': 'source_campaign_id',
         'method': 'llm', 'status': 'suggested', 'confidence': 0.95, 'retry_count': 2},
        {'source_column': 'Promo Campaign', 'target_table': 'coupon_campaigns', 'target_column': 'source_campaign_id',
         'method': 'llm', 'status': 'suggested', 'confidence': 0.6},
        {'source_column': 'Old', 'target_table': 'customers', 'target_column': 'email', 'method': 'llm',
         'status': 'needs_review', 'review_note': 'target_collision: customers.email is also proposed for X'},
    ]}
    rows = {row['source_column']: row for row in flag_document_collisions(document)['mappings']}
    assert rows['Offer Ref']['status'] == 'suggested' and rows['Offer Ref']['retry_count'] == 2
    assert rows['Promo Campaign']['status'] == 'needs_review'
    assert rows['Promo Campaign']['review_note'].startswith('target_collision:')
    assert rows['Old']['status'] == 'suggested' and rows['Old']['review_note'] is None


def test_single_column_retry_flags_clash_and_rebuilds_links_after_merge(client):
    body = mapped(client, [('one.csv', 'customer,email,Mystery\n001,a@example.com,x\n')])
    file = body['files'][0]
    fresh = deepcopy(file['document'])
    for row in fresh['mappings']:
        if row['source_column'] == 'Mystery':
            row.update(target_table='customers', target_column='email', method='llm', status='suggested',
                       confidence=0.5, ai_attempts=1, ai_outcome='mapped')
    fresh['llm'] = {'used': True, 'error': None}
    with patch('apps.mapping.llm.GeminiColumnClient'), \
         patch('apps.mapping.mapper.map_csv', return_value=Mock(to_dict=lambda: fresh)), \
         patch('apps.ingestion.relationships.auto_links', return_value={'links': [], 'channel': None, 'needs_you': ['after merge']}) as links:
        result = client.post(f"/api/ingestion/batches/{body['id']}/retry-column/",
            {'file_id': file['id'], 'column': 'Mystery'}, format='json')
    assert result.status_code == 200, result.data
    assert result.data['mapping']['review_note'].startswith('target_collision:')
    targets = {row['source_column']: row.get('target_column') for row in links.call_args.args[0].document['mappings']}
    assert targets['Mystery'] == 'email'
    from apps.ingestion.models import UploadFile
    assert UploadFile.objects.get(id=file['id']).document['links']['needs_you'] == ['after merge']


def test_save_error_names_file_columns_and_target(client):
    body = mapped(client, [('one.csv', 'email,Contact\na@example.com,b@example.com\n')])
    file = body['files'][0]
    result = client.post(f"/api/ingestion/batches/{body['id']}/review/", {'revision': body['revision'], 'files': [{
        'file_id': file['id'], 'bindings': [], 'identity_columns': {}, 'deduplicate': False, 'set_targets': [
            {'source_column': 'email', 'target_table': 'customers', 'target_column': 'email'},
            {'source_column': 'Contact', 'target_table': 'customers', 'target_column': 'email'}]}],
        'segment_options': {'churn': {'enabled': False}}}, format='json')
    assert result.status_code == 400
    text = str(result.data)
    assert "one.csv" in text and "'email' and 'Contact'" in text and 'customers.email' in text


def test_column_retry_that_settles_a_failed_column_clears_stale_failure(client):
    from apps.ingestion import services
    from apps.ingestion.models import Batch, UploadFile
    body = mapped(client, [('one.csv', 'email,Activity ID\na@example.com,1\n')])
    file = UploadFile.objects.get(id=body['files'][0]['id'])
    document = deepcopy(file.document)
    for row in document['mappings']:
        if row['source_column'] == 'Activity ID':
            row.update(target_table=None, target_column=None, ai_outcome='request_failed', ai_attempts=3,
                       review_note='llm_error: 503 UNAVAILABLE')
    document['mapping_progress'] = {**document.get('mapping_progress', {}), 'failed_columns': ['Activity ID']}
    document['llm'] = {**document.get('llm', {}), 'error': 'llm_error: Gemini API error (HTTP 503)'}
    file.document = document
    file.save(update_fields=['document'])
    fresh = deepcopy(document)
    for row in fresh['mappings']:
        if row['source_column'] == 'Activity ID':
            row.update(ai_outcome='needs_review', ai_attempts=1, review_note=None)
    fresh['llm'] = {'used': True, 'error': None}
    with patch('apps.mapping.llm.GeminiColumnClient'), \
         patch('apps.mapping.mapper.map_csv', return_value=Mock(to_dict=lambda: fresh)):
        result = client.post(f"/api/ingestion/batches/{body['id']}/retry-column/",
            {'file_id': file.id, 'column': 'Activity ID'}, format='json')
    assert result.status_code == 200, result.data
    saved = UploadFile.objects.get(id=file.id).document
    assert saved['mapping_progress']['failed_columns'] == []
    assert saved['llm']['error'] is None
    assert services.mapping_counts(Batch.objects.get(id=body['id']))['failed'] == 0
