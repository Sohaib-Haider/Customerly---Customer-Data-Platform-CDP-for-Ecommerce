"""Missing links between uploaded files are suggested, never guessed, and listed all at once."""
from types import SimpleNamespace
from unittest.mock import patch

from .test_ingestion import client, canonical_tables, source, mapped, review, validate  # noqa: F401
from apps.ingestion import relationships
from apps.ingestion.relationships import suggest_links

ORDERS = ("orders.csv", "Source Order ID,Customer ID,Order Date\no1,c1,2026-01-02\no2,c2,2026-01-03\n")
PRODUCTS = ("products.csv", "Product ID,Title\np1,One\np2,Two\n")
PRODUCT_TARGETS = [("Product ID", "products", "source_product_id"), ("Title", "products", "name")]
LINES = ("lines.csv", "Order ID,Product ID,qty,price,sales\no1,p1,2,5,10\no2,p2,1,3,3\n")
MESSAGES = ("messages.csv", "Message ID,client_id,campaign_id\nm1,c1,k1\n")
ORDER_TARGETS = [("Source Order ID", "orders", "source_order_id"), ("Customer ID", "customers", "source_customer_id"),
                 ("Order Date", "orders", "order_date")]
LINE_TARGETS = [("Order ID", "orders", "source_order_id"), ("Product ID", "products", "source_product_id"),
                ("qty", "order_items", "quantity"), ("price", "order_items", "unit_price"), ("sales", "order_items", "sales_value")]


def reviewed(client, files, targets, bindings=None, key="k", namespace="shop"):
    body = mapped(client, files, key, source(client, namespace=namespace))
    return review(client, body, targets, bindings=bindings)


def links_of(client, body, name):
    detail = client.get(f"/api/ingestion/batches/{body['id']}/").json()
    file = next(item for item in detail["files"] if item["name"] == name)
    return {(link["source_column"], f"{link['target_table']}.{link['target_column']}") for link in file["suggested_links"]["links"]}


def test_orders_and_order_lines_get_their_missing_links(client):
    body = reviewed(client, [ORDERS, LINES], {"orders.csv": ORDER_TARGETS, "lines.csv": LINE_TARGETS})
    assert links_of(client, body, "orders.csv") == {("Customer ID", "orders.customer_id")}
    assert links_of(client, body, "lines.csv") == {("Order ID", "order_items.order_id"), ("Product ID", "order_items.product_id")}


def test_message_rows_get_customer_and_campaign_links_and_never_system_links(client):
    body = reviewed(client, [MESSAGES], {"messages.csv": [("Message ID", "message_sends", "source_message_id"),
        ("client_id", "customers", "source_customer_id"), ("campaign_id", "marketing_campaigns", "source_campaign_id")]})
    links = links_of(client, body, "messages.csv")
    assert links == {("client_id", "message_sends.customer_id"), ("campaign_id", "message_sends.campaign_id")}
    assert not any(target.endswith((".store_id", ".workflow_execution_id")) for _, target in links)


def test_existing_links_are_left_alone(client):
    bindings = {"orders.csv": [{"source_column": "Customer ID", "target_table": "orders", "target_column": "customer_id"}]}
    body = reviewed(client, [ORDERS], {"orders.csv": ORDER_TARGETS}, bindings=bindings)
    assert links_of(client, body, "orders.csv") == set()
    # Linking the column directly (instead of as a relationship) also counts.
    direct = [("Source Order ID", "orders", "source_order_id"), ("Customer ID", "orders", "customer_id"), ("Order Date", "orders", "order_date")]
    body = reviewed(client, [ORDERS], {"orders.csv": direct}, key="k2", namespace="other")
    assert links_of(client, body, "orders.csv") == set()


def test_skipped_columns_are_not_suggested():
    document = {"mappings": [{"source_column": "Source Order ID", "target_table": "orders", "target_column": "source_order_id", "status": "approved"},
                             {"source_column": "Customer ID", "target_table": "customers", "target_column": "source_customer_id", "status": "approved"}]}
    file = SimpleNamespace(approved_document=None, document=document)
    assert suggest_links(file)["links"]
    assert suggest_links(file, {"reject": ["Customer ID"]})["links"] == []


def test_two_possible_links_to_one_parent_are_never_guessed():
    real = relationships.get_catalog()
    tables = {name: dict(columns) for name, columns in real.tables.items()}
    tables["orders"]["billing_customer_id"] = SimpleNamespace(fk_reference="customers", nullable=True)
    document = {"mappings": [{"source_column": "Source Order ID", "target_table": "orders", "target_column": "source_order_id", "status": "approved"},
                             {"source_column": "Customer ID", "target_table": "customers", "target_column": "source_customer_id", "status": "approved"}]}
    with patch.object(relationships, "get_catalog", return_value=SimpleNamespace(tables=tables)):
        result = suggest_links(SimpleNamespace(approved_document=document, document=document))
    assert result["links"] == []
    assert result["ambiguous"] == [{"source_column": "Customer ID", "target_table": "orders", "parent_table": "customers",
                                    "options": ["billing_customer_id", "customer_id"]}]


def test_adding_the_suggested_links_lets_preprocessing_pass(client):
    targets = {"orders.csv": ORDER_TARGETS, "lines.csv": LINE_TARGETS, "products.csv": PRODUCT_TARGETS}
    body = reviewed(client, [ORDERS, LINES, PRODUCTS], targets)
    assert validate(client, body).status_code == 422
    detail = client.get(f"/api/ingestion/batches/{body['id']}/").json()
    bindings = {file["name"]: [{key: link[key] for key in ("source_column", "target_table", "target_column")}
                               for link in file["suggested_links"]["links"]] for file in detail["files"]}
    body = review(client, detail, targets, bindings=bindings)
    checked = validate(client, body)
    assert checked.status_code == 200, checked.json()["report"]
    assert checked.json()["report"]["counts"]["order_items"] == 2


def _doc(*rows):
    mappings = [{"source_column": source, "target_table": table, "target_column": column, "status": "suggested"} for source, table, column in rows]
    return SimpleNamespace(original_name="file.csv", approved_document={}, document={"mappings": mappings})


def test_mapping_sets_links_automatically():
    file = _doc(("Order ID", "orders", "source_order_id"), ("Product ID", "products", "source_product_id"), ("qty", "order_items", "quantity"))
    result = relationships.auto_links(file)
    assert {(link["source_column"], link["target_column"]) for link in result["links"]} == {("Order ID", "order_id"), ("Product ID", "product_id")}
    assert result["channel"] is None


def test_message_channel_is_added_only_when_every_value_is_known():
    file = _doc(("Message ID", "message_sends", "source_message_id"), ("channel", "message_sends", "channel"))
    with patch.object(relationships, "read_file", return_value=[{"channel": "Email"}, {"channel": "sms"}]):
        assert relationships.auto_links(file)["channel"]["operation"] == "channel_norm"
    with patch.object(relationships, "read_file", return_value=[{"channel": "pigeon"}]):
        result = relationships.auto_links(file)
    assert result["channel"] is None and any("pigeon" in item for item in result["needs_you"])


def test_file_that_fills_a_table_without_its_id_is_flagged():
    result = relationships.auto_links(_doc(("Order Date", "orders", "order_date")))
    assert any("fills orders but has no ID column" in item for item in result["needs_you"])


def test_mapped_files_carry_their_links(client):
    body = mapped(client, [ORDERS], "k", source(client))
    detail = client.get(f"/api/ingestion/batches/{body['id']}/").json()
    assert "links" in detail["files"][0]["document"]


def test_autofix_endpoint_is_gone(client):
    body = mapped(client, [ORDERS], "k", source(client))
    assert client.post(f"/api/ingestion/batches/{body['id']}/autofix/", {"revision": body["revision"]}, format="json").status_code == 404


def _review_post(client, body, targets):
    decisions = [{"file_id": file["id"], "bindings": [], "identity_columns": {}, "deduplicate": False,
                  "set_targets": [{"source_column": col, "target_table": table, "target_column": target}
                                  for col, table, target in targets.get(file["name"], [])]} for file in body["files"]]
    return client.post(f"/api/ingestion/batches/{body['id']}/review/", {"revision": body["revision"], "files": decisions,
                       "segment_options": {"churn": {"enabled": False}}}, format="json")


def test_message_file_without_a_campaign_column_is_stopped_at_review(client):
    file = ("messages.csv", "Message ID,client_id,type,channel,sent\nm1,c1,promo,email,2026-01-02 10:00:00\n")
    body = mapped(client, [file], "k", source(client))
    result = _review_post(client, body, {"messages.csv": [
        ("Message ID", "message_sends", "source_message_id"), ("client_id", "customers", "source_customer_id"),
        ("type", "message_sends", "message_type"), ("channel", "message_sends", "channel"), ("sent", "message_sends", "sent_at")]})
    assert result.status_code == 400
    assert "message_sends.campaign_id is required" in str(result.data)


def test_holidays_not_in_the_shared_calendar_are_stopped_at_review(client):
    import uuid
    from apps.analytics.tests.test_customer360 import insert
    insert("holidays", id=str(uuid.uuid4()), date="2026-12-25", holiday="Christmas")
    targets = {"holidays.csv": [("Date", "holidays", "date"), ("Holiday", "holidays", "holiday")]}
    known = mapped(client, [("holidays.csv", "Date,Holiday\n2026-12-25,Christmas\n")], "k1", source(client))
    assert _review_post(client, known, targets).status_code == 200
    new = mapped(client, [("holidays.csv", "Date,Holiday\n2026-12-25,Christmas\n2026-07-04,Founders Day\n")], "k2",
                 source(client, namespace="other"))
    result = _review_post(client, new, targets)
    assert result.status_code == 400
    assert "1 holiday row is not in the shared holiday calendar" in str(result.data)
