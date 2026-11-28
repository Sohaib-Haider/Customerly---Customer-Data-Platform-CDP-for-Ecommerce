from types import SimpleNamespace
from unittest.mock import Mock

from apps.mapping.llm import GeminiColumnClient, PendingColumn, _MappingResponseSchema
from apps.mapping.detect import detect_kinds
from apps.mapping.schema_catalog import get_catalog
from apps.mapping.mapper import map_csv


def test_uncertain_column_stops_after_three_attempts():
    client = GeminiColumnClient(api_key='synthetic-test-key')
    response = SimpleNamespace(parsed=_MappingResponseSchema(suggestions=[]))
    generate = Mock(return_value=response)
    client._client = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
    outcome = client.suggest([PendingColumn('Mystery', {})], get_catalog(), detect_kinds(['Mystery']))
    assert generate.call_count == 3 and outcome.attempts == 3


def test_explicit_unsupported_stops_without_pointless_retries():
    client = GeminiColumnClient(api_key='synthetic-test-key')
    response = SimpleNamespace(parsed=_MappingResponseSchema(suggestions=[{
        'source_column': 'Mystery', 'target_table': None, 'target_column': None,
        'resolution': 'unsupported_schema', 'explanation': 'No field for this concept.'}]))
    generate = Mock(return_value=response)
    client._client = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
    outcome = client.suggest([PendingColumn('Mystery', {})], get_catalog(), detect_kinds(['Mystery']))
    assert generate.call_count == 1 and outcome.suggestions[0].resolution == 'unsupported_schema'


def test_reason_and_attempt_count_survive_mapping_document(tmp_path):
    from apps.mapping.llm import LLMOutcome, LLMSuggestion
    from apps.mapping.models import MappingResult
    path = tmp_path / 'input.csv'
    path.write_text('Mystery\nsample\n')
    client = Mock(model='fake')
    client.suggest.return_value = LLMOutcome(suggestions=[LLMSuggestion('Mystery', None, None, 0.9,
        'No target supports this attribute.', resolution='unsupported_schema')], attempts=1)
    result = map_csv(path, llm_client=client)
    saved = MappingResult.from_dict(result.to_dict()).mapping_for('Mystery')
    assert saved.review_note.startswith('unsupported_schema:') and saved.ai_attempts == 1


def test_column_outcomes_distinguish_success_api_failure_and_no_schema_match(tmp_path):
    from apps.mapping.llm import LLMOutcome, LLMSuggestion, LLMError
    from apps.mapping.models import MappingResult
    names = ['unknown_success', 'unknown_failure', 'unknown_unsupported', 'unknown_uncertain']
    path = tmp_path / 'columns.csv'
    path.write_text(','.join(names) + '\n' + ','.join(['sample'] * 4) + '\n')
    def suggest(pending, *_):
        name = pending[0].source_column
        if name == 'unknown_failure':
            error = LLMError('HTTP 503 exhausted')
            error.attempts, error.http_status = 3, 503
            raise error
        if name == 'unknown_success':
            return LLMOutcome([LLMSuggestion(name, 'customers', 'email', .95, 'Email attribute', resolution='matched')])
        if name == 'unknown_unsupported':
            return LLMOutcome([LLMSuggestion(name, None, None, .9, 'No field represents this concept', resolution='unsupported_schema')])
        return LLMOutcome(attempts=3)
    snapshots = []
    result = map_csv(path, llm_client=Mock(model='fake', suggest=suggest), progress_callback=snapshots.append)
    for document in [snapshots[-1], result.to_dict()]:
        rows = {row['source_column']: row for row in document['mappings']}
        assert rows['unknown_success']['ai_outcome'] == 'mapped'
        assert rows['unknown_failure']['ai_outcome'] == 'request_failed'
        assert rows['unknown_failure']['ai_error_code'] == 503
        assert rows['unknown_failure']['ai_attempts'] == 3
        assert rows['unknown_unsupported']['ai_outcome'] == 'no_schema_match'
        assert rows['unknown_uncertain']['ai_outcome'] == 'needs_review'
        assert rows['unknown_uncertain']['ai_error_code'] is None
    restored = MappingResult.from_dict(result.to_dict()).to_dict()
    assert restored['mappings'] == result.to_dict()['mappings']


def test_gemini_503_retries_three_times_and_exposes_status_code():
    import pytest
    from unittest.mock import patch
    from google.genai.errors import ServerError
    from apps.mapping.llm import LLMError
    client = GeminiColumnClient(api_key='synthetic-test-key')
    generate = Mock(side_effect=ServerError(503, {'error': {'message': 'Unavailable', 'status': 'UNAVAILABLE'}}))
    client._client = SimpleNamespace(models=SimpleNamespace(generate_content=generate))
    with patch('apps.mapping.llm.time.sleep'), pytest.raises(LLMError) as failure:
        client.suggest([PendingColumn('Mystery', {})], get_catalog(), detect_kinds(['Mystery']))
    assert generate.call_count == 3
    assert failure.value.http_status == 503
    assert failure.value.attempts == 3
