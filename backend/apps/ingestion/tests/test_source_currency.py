"""Every new source declares a real currency; older sources can declare it once."""
from apps.ingestion.models import Source
from .test_ingestion import client, canonical_tables, source, token, OTHER_STORE, OTHER_USER  # noqa: F401 (fixtures)


def _create(client, **overrides):
    body = {"namespace": "shop", "name": "Shop", "currency": "GBP", "analytics_profile": "generic", **overrides}
    if overrides.get("currency") is ...:
        body.pop("currency")
    return client.post("/api/ingestion/sources/", body, format="json")


def _legacy(store):
    return Source.objects.create(store_id=store, namespace="legacy", name="Legacy", currency=None)


def test_currency_is_required_for_every_profile(client):
    assert _create(client, currency=...).status_code == 400
    assert _create(client, currency=None).status_code == 400
    assert _create(client, currency="").status_code == 400


def test_unknown_currency_codes_are_rejected(client):
    response = _create(client, currency="GPB")
    assert response.status_code == 400
    assert "ISO 4217" in str(response.data)
    assert _create(client, currency="gbp").status_code == 400


def test_valid_currency_creates_a_generic_source(client):
    response = _create(client, currency="PKR")
    assert response.status_code == 201, response.data
    assert Source.objects.get(id=response.json()["id"]).currency == "PKR"


def test_legacy_source_currency_can_be_set_once(client):
    from .test_ingestion import STORE
    legacy = _legacy(STORE)
    url = f"/api/ingestion/sources/{legacy.id}/"
    first = client.patch(url, {"currency": "PKR"}, format="json")
    assert first.status_code == 200, first.data
    assert first.json()["currency"] == "PKR"
    second = client.patch(url, {"currency": "USD"}, format="json")
    assert second.status_code == 409
    legacy.refresh_from_db()
    assert legacy.currency == "PKR"


def test_set_currency_rejects_bad_input(client):
    from .test_ingestion import STORE
    url = f"/api/ingestion/sources/{_legacy(STORE).id}/"
    assert client.patch(url, {"currency": "GPB"}, format="json").status_code == 400
    assert client.patch(url, {"currency": "GBP", "name": "renamed"}, format="json").status_code == 400
    assert client.patch(url, {}, format="json").status_code == 400


def test_other_store_source_is_not_found_and_unchanged(client):
    other = _legacy(OTHER_STORE)
    assert client.patch(f"/api/ingestion/sources/{other.id}/", {"currency": "GBP"}, format="json").status_code == 404
    other.refresh_from_db()
    assert other.currency is None


def test_set_currency_requires_authentication(client):
    from .test_ingestion import STORE
    legacy = _legacy(STORE)
    client.credentials()
    assert client.patch(f"/api/ingestion/sources/{legacy.id}/", {"currency": "GBP"}, format="json").status_code == 401
