from types import SimpleNamespace
import uuid
from unittest.mock import patch

from django.core.files.uploadedfile import SimpleUploadedFile
import pytest

from core.api import InputTooLarge
from apps.ingestion.limits import MAX_BATCH_BYTES, MAX_BATCH_FILES
from apps.ingestion.serializers import CreateBatchSerializer
from apps.ingestion.services import create_batch
from .test_ingestion import client, canonical_tables, source, create, review, validate, process


def test_fifty_files_can_be_uploaded_and_limits_are_advertised(client):
    source_id = source(client)
    files = [(f'part-{i}.csv', f'customer,email\n{i:04d},person{i}@example.com\n') for i in range(50)]
    response = create(client, source_id, files)
    assert len(response.data['files']) == MAX_BATCH_FILES
    limits = client.get('/api/ingestion/sources/').data['upload_limits']
    assert limits['max_files'] == 50 and limits['max_batch_bytes'] == MAX_BATCH_BYTES
    assert limits['max_rows_per_file'] == 10000
    mapped = client.post(f"/api/ingestion/batches/{response.data['id']}/map/",
        {'revision': 0, 'use_llm': False}, format='json')
    assert mapped.status_code == 200, mapped.data
    targets = {name: [('customer', 'customers', 'source_customer_id'), ('email', 'customers', 'email')]
               for name, _ in files}
    approved = review(client, mapped.json(), targets)
    checked = validate(client, approved)
    assert checked.status_code == 200, checked.data
    saved = process(client, checked.json())
    assert saved.status_code == 200, saved.data
    assert saved.data['report']['counts']['customers'] == 50


def test_fifty_one_files_are_rejected_by_api_serializer():
    serializer = CreateBatchSerializer(data={'source_id': uuid.uuid4(), 'request_key': 'limits',
        'files': [SimpleUploadedFile(f'{i}.csv', b'id\n1\n') for i in range(51)]})
    assert not serializer.is_valid() and 'files' in serializer.errors


def test_total_size_is_checked_before_any_csv_is_read():
    files = [SimpleNamespace(size=3 * 1024 * 1024) for _ in range(34)]
    with patch('apps.ingestion.services.read_csv_upload') as read:
        with pytest.raises(InputTooLarge):
            create_batch(None, uuid.uuid4(), 'oversized', files)
        read.assert_not_called()
