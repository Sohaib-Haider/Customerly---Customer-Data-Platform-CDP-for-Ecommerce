"""Automatic high-value audience membership from stored, comparable CLV estimates."""
from decimal import Decimal, InvalidOperation
from math import ceil
from django.db import connection, transaction
from django.utils import timezone
from ..models import SegmentPrediction, CustomerMembership
from .catalog import get_definition
from .database import db_uuid


def update_top_clv(store_id):
    """Rank eligible store customers in GBP; ties use stable customer UUID order."""
    with transaction.atomic():
        if connection.vendor == 'postgresql':
            # Serialize store-wide ranking across workers/uploads.
            import hashlib
            lock = int.from_bytes(hashlib.sha256(f'clv-ranking:{store_id}'.encode()).digest()[:8], 'big', signed=True)
            with connection.cursor() as cursor:
                cursor.execute('SELECT pg_advisory_xact_lock(%s)', [lock])
        definition = get_definition('clv')
        rows = list(SegmentPrediction.objects.filter(store_id=store_id, segment=definition))
        ranked = []
        for row in rows:
            p = row.result.get('prediction') or {}
            value = p.get('predicted_revenue_gbp', p.get('predicted_revenue') if p.get('currency') == 'GBP' else None)
            try:
                amount = Decimal(str(value))
                if row.status == 'predicted' and amount.is_finite() and amount >= 0:
                    ranked.append((amount, str(row.customer_id), row))
            except (InvalidOperation, ValueError, TypeError):
                continue
        ranked.sort(key=lambda item: (-item[0], item[1]))
        selected = {item[2].customer_id for item in ranked[:ceil(len(ranked) * .2)]}
        CustomerMembership.objects.filter(store_id=store_id, segment=definition).exclude(customer_id__in=selected).delete()
        now = timezone.now()
        CustomerMembership.objects.bulk_create([CustomerMembership(store_id=store_id, customer_id=key,
            segment=definition, assigned_at=now, score=None) for key in selected], batch_size=100,
            update_conflicts=True, unique_fields=['store', 'customer', 'segment'], update_fields=['assigned_at', 'score'])
        for row in rows:
            member = row.customer_id in selected
            row.result['membership'] = {'updated': True, 'is_member': member}
            row.result['membership_policy'] = {'requested': True, 'updated': True, 'rule': 'top_20_percent',
                'fraction': .2, 'eligible_customers': len(ranked), 'currency': 'GBP', 'threshold': None}
        if rows:
            SegmentPrediction.objects.bulk_update(rows, ['result'], batch_size=100)
        return len(selected)
