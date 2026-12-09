"""Database work during preprocessing and saving is done in bulk, not per record."""
from unittest.mock import patch

from django.db import connection
from django.test.utils import CaptureQueriesContext
import pytest

from apps.analytics.tests.test_customer360 import canonical_tables, insert  # noqa: F401
from apps.ingestion import compiler
from apps.ingestion.compiler import compile_batch, fetch_many, save_records
from apps.ingestion.models import Batch, SegmentJob
from apps.ingestion.tests.test_ingestion import client, source, mapped, review, validate, process  # noqa: F401

TARGETS = {"customers.csv": [("customer", "customers", "source_customer_id"), ("email", "customers", "email")],
           "orders.csv": [("order", "orders", "source_order_id"), ("date", "orders", "order_date")]}
BINDINGS = {"orders.csv": [{"source_column": "customer", "target_table": "orders", "target_column": "customer_id"}]}


def files(count, start=0):
    customers = "customer,email\n" + "".join(f"c{i},c{i}@x.com\n" for i in range(start, start + count))
    orders = "order,customer,date\n" + "".join(f"o{i},c{i},2026-01-02\n" for i in range(start, start + count))
    return [("customers.csv", customers), ("orders.csv", orders)]


def prepared(client, content, key, source_id, *, segments=None):
    body = mapped(client, content, key, source_id)
    names = {name for name, _ in content}
    return review(client, body, {k: v for k, v in TARGETS.items() if k in names},
                  bindings={k: v for k, v in BINDINGS.items() if k in names}, segment_options=segments)


def compile_queries(batch_id):
    batch = Batch.objects.get(id=batch_id)
    with CaptureQueriesContext(connection) as queries:
        records, _ = compile_batch(batch)
    lookups = [q["sql"] for q in queries.captured_queries if q["sql"].lstrip().upper().startswith('SELECT * FROM "')]
    return records, lookups


def test_lookup_queries_do_not_grow_with_record_count(client):
    src = source(client)
    small = prepared(client, files(5), "small", src)
    large = prepared(client, files(300, start=1000), "large", src)
    _, small_lookups = compile_queries(small["id"])
    records, large_lookups = compile_queries(large["id"])
    assert len(records["customers"]) == 300 and len(records["orders"]) == 300
    assert len(large_lookups) == len(small_lookups) <= 4


def test_saved_parents_are_found_in_bulk_and_reused(client):
    src = source(client)
    first = prepared(client, files(20), "first", src)
    assert validate(client, first).status_code == 200
    assert process(client, first).status_code == 200
    with connection.cursor() as cursor:
        cursor.execute("SELECT id, source_customer_id FROM customers")
        saved = {key: str(value) for value, key in cursor.fetchall()}
    # New orders for saved customers: every customer is found in the database with one lookup.
    new_orders = "order,customer,date\n" + "".join(f"n{i},c{i},2026-01-02\n" for i in range(20))
    second = prepared(client, [("orders.csv", new_orders)], "second", src)
    records, lookups = compile_queries(second["id"])
    assert len([sql for sql in lookups if 'FROM "customers"' in sql]) == 1
    assert len(records["orders"]) == 20
    for order in records["orders"].values():
        number = order["source_order_id"].split(":n")[1]
        assert order["customer_id"] == saved[f"shop:c{number}"]
        assert order["_existing"] is False
    # Re-sending orders that are already saved reuses them as-is.
    third = prepared(client, [files(20)[1]], "third", src)
    records, _ = compile_queries(third["id"])
    assert all(order["_existing"] for order in records["orders"].values())


def test_chunked_lookups_and_inserts_give_the_same_result(client):
    src = source(client)
    body = prepared(client, files(7), "chunks", src)
    batch = Batch.objects.get(id=body["id"])
    expected, _ = compile_batch(batch)
    with patch.object(compiler, "LOOKUP_CHUNK", 2), patch.object(compiler, "INSERT_ROWS", 3):
        records, _ = compile_batch(batch)
        assert {t: sorted(r["id"] for r in rows.values()) for t, rows in records.items()} == \
               {t: sorted(r["id"] for r in rows.values()) for t, rows in expected.items()}
        result = save_records(records)
    assert result == {"counts": {"customers": 7, "orders": 7}, "skipped_existing": {}}
    assert all(r["_inserted"] for table in ("customers", "orders") for r in records[table].values())
    # Saving the same records again inserts nothing and reports them as skipped.
    again = save_records(records)
    assert again == {"counts": {}, "skipped_existing": {"customers": 7, "orders": 7}}
    assert not any(r["_inserted"] for table in ("customers", "orders") for r in records[table].values())


def test_process_saves_in_bulk_without_prediction_jobs(client):
    src = source(client)
    body = prepared(client, files(40), "jobs", src, segments={"churn": {"enabled": True}})
    assert validate(client, body).status_code == 200
    with CaptureQueriesContext(connection) as queries:
        response = process(client, body)
    assert response.status_code == 200, response.data
    inserts = [q["sql"] for q in queries.captured_queries if q["sql"].lstrip().upper().startswith(('INSERT INTO "CUSTOMERS"', 'INSERT INTO "ORDERS"'))]
    assert len(inserts) == 2
    assert SegmentJob.objects.filter(batch_id=body["id"]).count() == 0
    assert response.json()["report"]["affected_customers"] == 40
    with connection.cursor() as cursor:
        cursor.execute("SELECT count(*) FROM orders")
        assert cursor.fetchone()[0] == 40


def test_fetch_many_only_accepts_known_tables_and_columns(canonical_tables):  # noqa: F811
    assert fetch_many("customers", "id", []) == []
    with pytest.raises(AssertionError):
        fetch_many("customers", "email", ["x"])
    with pytest.raises(AssertionError):
        fetch_many("not_a_table", "id", ["x"])
