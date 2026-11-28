from datetime import date
import uuid
from .test_audiences import audience_data, canonical_tables
from apps.analytics.tests.test_customer360 import insert
from ..models import Customer, SegmentPrediction, CustomerMembership
from ..services.membership import update_top_clv
from ..services.catalog import get_definition
from ..services.jobs import work_once


def test_automatic_preparation_selects_top_twenty_percent_using_gbp_values(audience_data):
    client, store, *_ = audience_data
    definition = get_definition('clv')
    SegmentPrediction.objects.filter(store_id=store, segment=definition).delete()
    eligible = []
    for index in range(7):
        customer_id = uuid.uuid4()
        insert('customers', id=customer_id.hex, store_id=store.hex, source_customer_id=f'shop:new{index}', created_at='2026-01-01', updated_at='2026-01-01')
        customer = Customer.objects.get(id=customer_id)
        # Source amounts deliberately reverse the GBP ranking.
        SegmentPrediction.objects.create(store_id=store, customer=customer, segment=definition, segment_key='clv',
            status='predicted', result={'prediction': {'currency': 'PKR', 'predicted_revenue': 70000-index*1000,
                                                     'predicted_revenue_gbp': index * 100}})
        eligible.append(customer.id)
    response = client.post('/api/audiences/prepare/', {}, format='json')
    assert response.status_code == 202
    # Existing fixture customers may lack scores, but no valid extra CLV predictions are introduced.
    while work_once():
        pass
    selected = set(CustomerMembership.objects.filter(store_id=store, segment=definition).values_list('customer_id', flat=True))
    assert selected == set(eligible[-2:])  # ceil(7 * 20%)
    assert SegmentPrediction.objects.filter(customer_id__in=eligible, result__membership_policy__rule='top_20_percent').count() == 7
