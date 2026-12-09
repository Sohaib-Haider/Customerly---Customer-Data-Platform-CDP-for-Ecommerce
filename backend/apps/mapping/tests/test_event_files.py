"""Activity/event files: detection, prompt rules, the products.* safety net and
requirement flags that belong to a source spelling, not to a target."""

from __future__ import annotations

import pytest

from apps.mapping.detect import detect_kinds
from apps.mapping.llm import LLMSuggestion, PendingColumn, build_prompt
from apps.mapping.mapper import _mapping_from_suggestion, map_csv
from apps.mapping.models import STATUS_NEEDS_REVIEW
from apps.mapping.review import apply_decisions
from apps.mapping.schema_catalog import get_catalog

WEB_ACTIVITY = ["Activity ID", "Visit ID", "Shopper", "Action", "Happened At", "SKU Code",
                "Category Num", "Category Path", "Brand Seen", "Shown Price"]
CLICKSTREAM = ["session_key", "visitor", "action", "ts", "item", "cat", "brand_name", "price_pkr"]


@pytest.mark.parametrize("columns", [WEB_ACTIVITY, CLICKSTREAM])
def test_activity_files_are_detected_as_events(columns):
    detection = detect_kinds(columns)
    assert detection.primary == "events"
    assert "products" not in detection.scores


@pytest.mark.parametrize("columns, kind", [
    (["Event ID", "user_id", "user_session", "event_type", "event_time", "product_id", "category_code", "brand", "price"], "events"),
    (["SKU Code", "Item Title", "Maker", "Aisle", "Division", "Sub Type", "List Price USD"], "products"),
    (["SKU", "Item Title", "Brand Name", "Category", "Sub Category", "Price (PKR)"], "products"),
    (["Source Order ID", "Customer ID", "Order Date", "Order Timestamp", "Week No", "Day No", "Store ID"], "transactions"),
    (["CustomerID", "Gender", "Satisfaction (1-5)", "Complained?", "Churned"], "customers"),
    (["Msg ID", "Campaign Code", "Recipient", "Sent Time", "Opened?", "Clicked?"], "messages"),
])
def test_other_files_keep_their_kind(columns, kind):
    assert detect_kinds(columns).primary == kind


def test_prompt_states_event_detail_and_id_rules():
    prompt = build_prompt([PendingColumn("Brand Seen", {"name": "Brand Seen"})], get_catalog(), detect_kinds(WEB_ACTIVITY))
    assert "Product details shown in an event belong to the EVENT" in prompt
    assert "Never map an event file's columns to products.name, products.brand" in prompt
    assert "A numeric or ID-like column" in prompt


def suggest(column, table, target, columns=WEB_ACTIVITY, dtype="string"):
    return _mapping_from_suggestion(
        PendingColumn(column, {"name": column, "inferred_dtype": dtype}),
        LLMSuggestion(column, table, target, 0.9, "Gemini says so", "matched"),
        catalog=get_catalog(), detection=detect_kinds(columns), llm_info={})


@pytest.mark.parametrize("column, target, dtype, expected", [
    ("Brand Seen", "brand", "string", "brand"),
    ("Shown Price", "unit_price", "decimal", "price"),
    ("Category Num", "category", "integer", "category_id"),
    ("Category Path", "category", "string", "category_code"),
])
def test_event_file_product_details_move_to_events(column, target, dtype, expected):
    row = suggest(column, "products", target, dtype=dtype)
    assert (row.target_table, row.target_column) == ("events", expected)
    assert f"Moved from products.{target}" in row.explanation


def test_event_file_never_fills_products_name():
    row = suggest("Item Label", "products", "name")
    assert row.target_table is None and row.status == STATUS_NEEDS_REVIEW


def test_product_file_keeps_products_targets():
    catalog_columns = ["SKU Code", "Item Title", "Maker", "Aisle", "Division"]
    row = suggest("Maker", "products", "brand", columns=catalog_columns)
    assert (row.target_table, row.target_column) == ("products", "brand")


def test_ai_pick_does_not_inherit_another_columns_calculation_flag():
    orders = ["Order Ref", "Buyer", "Placed On", "Placed At"]
    placed = suggest("Placed At", "orders", "order_timestamp", columns=orders)
    assert "calculation" not in placed.requires
    trans = suggest("TRANS_TIME", "orders", "order_timestamp", columns=["BASKET_ID", "DAY", "TRANS_TIME"])
    assert "calculation" in trans.requires


def test_manual_pick_rebuilds_flags_for_the_target(tmp_path):
    path = tmp_path / "orders.csv"
    path.write_text("Placed At,TRANS_TIME,Buyer\n2026-01-01 10:00,1430,C1\n", encoding="utf-8")
    result = map_csv(path, use_llm=False)
    placed = result.mapping_for("Placed At")
    placed.requires = ["calculation"]  # stale flag from an older suggestion
    apply_decisions(result, set_targets=[
        ("Placed At", "orders", "order_timestamp"),
        ("TRANS_TIME", "orders", "order_timestamp"),
        ("Buyer", "orders", "customer_id"),
    ])
    assert "calculation" not in result.mapping_for("Placed At").requires
    assert "calculation" in result.mapping_for("TRANS_TIME").requires
    assert "relationship_resolution" in result.mapping_for("Buyer").requires
