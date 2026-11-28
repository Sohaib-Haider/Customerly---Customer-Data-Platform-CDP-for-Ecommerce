"""Run, persist, and optionally update explicit memberships in one transaction."""

from decimal import Decimal
import hashlib

from django.db import connection, transaction
from django.utils import timezone

from ..models import CustomerMembership, SegmentPrediction
from ..predictors.clv.features import observation_cutoff
from .catalog import get_definition, registry_matches
from .database import churn_inputs, clv_purchases, get_customer
from .results import SegmentError, unavailable
from .runner import run_segment
from .logging import after_commit, logged, progress


@logged('customer_prediction')
def execute_customer(key, store_id, customer_id, *, observation_date=None, currency=None,
                     membership_threshold=None, update_memberships=False, persist=True, defer_memberships=False):
    if update_memberships and not persist:
        raise ValueError("Membership updates require persistence.")
    if membership_threshold is not None:
        threshold = Decimal(str(membership_threshold))
        if not threshold.is_finite() or threshold < 0 or (key == "churn" and threshold > 1):
            raise ValueError("The membership threshold is outside the segment's allowed range.")
    if key == "clv":
        if currency is None:
            from apps.ingestion.source_metadata import metadata as source_metadata
            person = get_customer(store_id, customer_id)
            prefix = person.source_customer_id.split(':', 1)[0]
            declaration = source_metadata(store_id, prefix) if prefix != 'ret' else {'currency': 'GBP'}
            currency = declaration.get('currency') if declaration else None
        if observation_date is None:
            from datetime import date, timedelta
            from .database import db_uuid
            with connection.cursor() as cursor:
                cursor.execute('SELECT MAX(order_date) FROM orders WHERE store_id=%s AND customer_id=%s',
                               [db_uuid(store_id), db_uuid(customer_id)])
                last = cursor.fetchone()[0]
            observation_date = (date.fromisoformat(last) if isinstance(last, str) else last) + timedelta(days=1) if last else date.today()
        if not currency:
            raise ValueError("CLV requires an explicit source currency declaration.")
        try:
            observation_date = observation_cutoff(observation_date).date()
        except SegmentError:
            raise ValueError("CLV requires an explicit source-local observation date.") from None
    with transaction.atomic():
        progress('database.read.started', 'Reading customer data for this segment.', segment=key)
        if persist and connection.vendor == "postgresql":
            progress('database.lock.waiting', 'Waiting for this customer and segment prediction lock.', segment=key)
            lock_id = int.from_bytes(hashlib.sha256(f"segments:{store_id}:{key}:{customer_id}".encode()).digest()[:8], "big", signed=True)
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_advisory_xact_lock(%s)", [lock_id])
            progress('database.lock.acquired', 'Prediction lock acquired.', segment=key)
        customer = get_customer(store_id, customer_id)
        definition = get_definition(key)
        progress('database.customer.loaded', 'Customer and segment definition found.', segment=key)
        if persist and key == "clv":
            previous_date = SegmentPrediction.objects.filter(store_id=store_id, customer=customer, segment=definition).values_list("observation_date", flat=True).first()
            if previous_date is not None and observation_date < previous_date:
                raise ValueError("An older observation date cannot replace a newer stored prediction; use persist=false for historical evaluation.")
        try:
            if key == "churn":
                progress('database.inputs.loaded', 'Churn inputs read; checking eligibility before model prediction.', segment=key)
                result = run_segment(key, values=churn_inputs(customer))
            else:
                purchases = clv_purchases(customer, observation_date, currency=currency)
                progress('database.history.loaded', 'Purchase history read; preparing CLV features.', segment=key, purchase_lines=len(purchases))
                result = run_segment(key, purchases=purchases,
                                     observation_date=observation_date, currency=currency)
        except SegmentError as exc:
            progress('data.unavailable', 'Data read or preparation could not satisfy the model requirements.', segment=key, reason=exc.code)
            result = unavailable(key, exc.code, str(exc))
        digest = result.metadata.get("artifact_sha256")
        if result.status == "predicted" and not registry_matches(definition, digest):
            progress('model.registry.rejected', 'Local model does not match the registered artifact.', segment=key)
            result = unavailable(key, "model_registry_mismatch", "Initialize the registry for the exact local model before scoring.")
        elif result.status == 'predicted':
            progress('model.registry.verified', 'Prediction used the registered model artifact.', segment=key)
        progress('prediction.outcome', 'Model run outcome is ready.', segment=key, status=result.status,
                 reasons=','.join(reason.code for reason in result.reasons) or 'none')
        payload = result.as_dict()
        membership = {"updated": False, "is_member": None}
        if persist:
            data_failures = {"data_unavailable", "unsupported_population", "missing_unit_price",
                             "inconsistent_purchase_amount", "inconsistent_source_identity", "inconsistent_purchase_date", "inconsistent_tenant_history", "conflicting_invoice"}
            # Infrastructure/model errors must not erase a previously valid audience.
            can_update = result.status == "predicted" or any(reason.code in data_failures for reason in result.reasons)
            if update_memberships and can_update and not (key == "clv" and membership_threshold is None):
                value = (result.prediction.get("churn_probability") if key == "churn" else result.prediction.get("predicted_revenue")) if result.prediction else None
                is_member = result.status == "predicted" and (result.prediction.get("predicted_class") == 1 if key == "churn" and membership_threshold is None else Decimal(str(value)) >= threshold)
                if is_member:
                    CustomerMembership.objects.update_or_create(store_id=store_id, customer=customer, segment=definition,
                        defaults={"score": Decimal(str(value)) if key == "churn" else None, "assigned_at": timezone.now()})
                else:
                    CustomerMembership.objects.filter(store_id=store_id, customer=customer, segment=definition).delete()
                membership = {"updated": True, "is_member": is_member}
                progress('membership.write.pending', 'Explicit membership decision written inside the current transaction.', segment=key, included=is_member)
            else:
                progress('membership.write.skipped', 'Membership was not requested or the outcome does not permit changing it.', segment=key)
            payload["membership_policy"] = {"requested": update_memberships, "updated": membership["updated"],
                "threshold": str(membership_threshold) if update_memberships else None,
                "currency": currency if key == "clv" else None}
            payload["membership"] = membership
            SegmentPrediction.objects.update_or_create(store_id=store_id, customer=customer, segment=definition,
                defaults={"segment_key": key, "status": result.status, "result": payload,
                          "observation_date": observation_date if key == "clv" else None})
            if key == 'clv' and update_memberships and membership_threshold is None and not defer_memberships:
                from .membership import update_top_clv
                update_top_clv(store_id)
                saved = SegmentPrediction.objects.get(store_id=store_id, customer=customer, segment=definition)
                payload['membership'] = membership = saved.result['membership']
                payload['membership_policy'] = saved.result['membership_policy']
            progress('prediction.save.pending' , 'Result written inside transaction; waiting for commit.', segment=key)
            after_commit('prediction.save.committed', 'Prediction result committed to database.',
                segment=key, store_id=store_id, customer_id=customer_id)
        else:
            progress('prediction.save.skipped', 'Persistence disabled; this result was not saved.', segment=key)
        return {"customer_id": str(customer.id), "persisted": persist, "membership": membership, **payload}
