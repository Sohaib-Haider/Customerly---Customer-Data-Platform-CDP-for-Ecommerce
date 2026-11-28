"""Currency-path checks use fixed reference rates, never fit or evaluate models."""
from dataclasses import replace
from datetime import date
from decimal import Decimal
from unittest.mock import patch, MagicMock
import json
import pytest

from ..services.currency import Conversion, conversion, _reference_rate
from ..services.results import SegmentError
from ..predictors.clv.features import PurchaseLine
from ..predictors.clv.predictor import predict
from .test_database_api import records


def test_currency_conversion_matches_gbp_model_inputs_without_changing_purchases():
    gbp = [PurchaseLine('1', '00123', '2011-12-01', 2, Decimal('10.50'))]
    pkr = [replace(gbp[0], unit_price=Decimal('2100'))]
    expected = predict(gbp, '2011-12-09', currency='GBP')
    fx = Conversion('PKR', '0.005', '2011-12-08', 'test')
    with patch('apps.segments.services.currency._reference_rate', return_value=fx):
        result = predict(pkr, '2011-12-09', currency='PKR')
    assert result.status == expected.status == 'predicted'
    assert result.prediction['predicted_revenue_gbp'] == pytest.approx(expected.prediction['predicted_revenue'])
    assert result.prediction['predicted_revenue'] == pytest.approx(expected.prediction['predicted_revenue'] / .005)
    assert result.prediction['currency'] == 'PKR'
    assert pkr[0].unit_price == Decimal('2100')
    assert result.metadata['model_currency'] == 'GBP'


def test_rate_is_validated_and_cached():
    _reference_rate.cache_clear()
    response = MagicMock()
    response.__enter__.return_value.read.return_value = json.dumps({
        'base': 'USD', 'quote': 'GBP', 'date': '2026-01-02', 'rate': .75}).encode()
    with patch('apps.segments.services.currency.urlopen', return_value=response) as request:
        first = conversion('USD', '2026-01-03')
        assert conversion('USD', '2026-01-03') == first
        request.assert_called_once()
    _reference_rate.cache_clear()
    response.__enter__.return_value.read.return_value = json.dumps({
        'base': 'USD', 'quote': 'GBP', 'date': '2026-01-02', 'rate': -1}).encode()
    with patch('apps.segments.services.currency.urlopen', return_value=response):
        with pytest.raises(SegmentError, match='conversion rate'):
            conversion('USD', '2026-01-03')
    _reference_rate.cache_clear()


def test_gbp_never_needs_network():
    with patch('apps.segments.services.currency.urlopen', side_effect=AssertionError('No network')):
        assert conversion('GBP', '2011-12-09').rate_to_gbp == '1'


def test_worker_scores_declared_pkr_history_and_uses_gbp_membership_threshold(records):
    from apps.ingestion.models import Source
    from ..services.jobs import enqueue, work_once
    from ..models import SegmentPrediction, CustomerMembership
    from ..services.catalog import get_definition
    customer = records['retail']
    customer.source_customer_id = 'shop:001'
    customer.save()
    Source.objects.create(store_id=records['store'].id, namespace='shop', name='Shop', currency='PKR', analytics_profile='retail')
    fx = Conversion('PKR', '0.005', '2011-12-01', 'test')
    with patch('apps.segments.services.currency._reference_rate', return_value=fx):
        enqueue(records['store'].id, '0')
        while work_once():
            pass
    row = SegmentPrediction.objects.get(customer=customer, segment_key='clv')
    assert row.status == 'predicted'
    assert row.result['prediction']['currency'] == 'PKR'
    assert row.result['metadata']['currency_conversion']['rate_to_gbp'] == '0.005'
    assert CustomerMembership.objects.filter(customer=customer, segment=get_definition('clv')).exists()


def test_ingestion_jobs_use_automatic_cutoff_and_memberships_without_extra_inputs(records):
    import uuid
    from apps.ingestion.models import Source, Batch, SegmentJob
    from apps.ingestion.jobs import run_jobs
    from ..models import SegmentPrediction, CustomerMembership
    source = Source.objects.create(store_id=records['store'].id, namespace='shop', name='Shop', currency='GBP')
    batch = Batch.objects.create(store_id=records['store'].id, source=source, uploaded_by=uuid.uuid4(),
        request_key='automatic', fingerprint='test', status='segments_pending',
        review={'segment_options': {'clv': {'enabled': True, 'update_memberships': True}}})
    SegmentJob.objects.create(batch=batch, customer_id=records['retail'].id, segment_key='clv',
                              options={'currency': 'GBP', 'update_memberships': True})
    assert run_jobs(batch_id=batch.id) == 1
    batch.refresh_from_db()
    assert batch.status == 'completed'
    row = SegmentPrediction.objects.get(customer=records['retail'], segment_key='clv')
    assert row.observation_date == date(2011, 12, 2)
    assert row.result['membership_policy']['rule'] == 'top_20_percent'
    assert CustomerMembership.objects.filter(customer=records['retail']).exists()


def test_direct_segment_api_derives_clv_date_currency_and_default_membership(records):
    result = records['client'].post('/api/segments/clv/run/',
        {'customer_ids': [str(records['retail'].id)], 'update_memberships': True}, format='json')
    assert result.status_code == 200, result.data
    assert result.data['results'][0]['membership']['is_member'] is True
    assert result.data['results'][0]['membership_policy']['rule'] == 'top_20_percent'


def test_churn_automatic_membership_uses_predicted_class(records):
    from ..services.execution import execute_customer
    result = execute_customer('churn', records['store'].id, records['churn'].id, update_memberships=True)
    assert result['status'] == 'predicted'
    assert result['membership']['is_member'] == (result['prediction']['predicted_class'] == 1)
