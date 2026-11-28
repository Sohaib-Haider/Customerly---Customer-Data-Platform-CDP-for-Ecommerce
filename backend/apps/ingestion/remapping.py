"""Retry selected AI suggestions without resetting unrelated mappings/review."""
from pathlib import Path
import tempfile

from django.db import transaction
from rest_framework.exceptions import ValidationError

from apps.mapping.mapper import map_csv
from apps.mapping.models import MappingResult
from .activity import emit
from .compiler import read_file
from .services import batch_for, canonical_upload, check_revision, writable, Conflict


def retry_mapping(principal, batch_id, revision, files):
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        check_revision(batch, revision)
        writable(batch)
        if batch.status not in {'mapped', 'reviewed', 'validated', 'validation_failed'}:
            raise Conflict('Map uploaded files before retrying AI suggestions.')
        uploaded = {str(file.id): file for file in batch.files.all()}
        ids = [str(item['file_id']) for item in files]
        if len(ids) != len(set(ids)) or any(key not in uploaded for key in ids):
            raise ValidationError('Select each file once, from this upload only.')
        selections = []
        for item in files:
            file = uploaded[str(item['file_id'])]
            names = set(file.document.get('source', {}).get('columns', []))
            columns = list(dict.fromkeys(item['columns']))
            if set(columns) - names:
                raise ValidationError('A selected field does not exist in its uploaded file.')
            saved = next((row for row in batch.review.get('files', []) if str(row['file_id']) == str(file.id)), {})
            protected = set(saved.get('approve', [])) | set(saved.get('reject', []))
            protected.update(row['source_column'] for row in saved.get('set_targets', []))
            if saved.get('approve_suggested') or saved.get('approve_exact'):
                protected.update(row['source_column'] for row in file.document['mappings']
                    if (saved.get('approve_suggested') and row.get('status') == 'suggested')
                    or (saved.get('approve_exact') and row.get('method') == 'exact'))
            columns = [name for name in columns if name not in protected]
            if columns:
                selections.append((file, columns))
        if not selections:
            raise ValidationError('No unapproved fields selected. Approved decisions are protected.')
        token = batch.active_operation_id
        batch.status, batch.report = 'mapped', {}
        batch.revision += 1
        batch.save()
    for file, columns in selections:
        with transaction.atomic():
            batch = batch_for(principal, batch_id, lock=True)
            if batch.active_operation_id != token:
                raise Conflict('A newer mapping operation owns this batch.')
            file.status = 'mapping'
            file.save(update_fields=['status'])
            emit(batch, 'mapping', 'mapping.retry_file_started', f'Retrying AI mapping for {file.original_name}.',
                 metadata={'file_id': str(file.id), 'file_name': file.original_name})
        try:
            read_file(file)
            with tempfile.TemporaryDirectory(prefix='customerly-remap-') as directory:
                from .storage import storage
                path = Path(directory) / 'upload.csv'
                with storage().open(file.storage_name, 'rb') as handle:
                    path.write_bytes(handle.read())
                fresh = map_csv(path, use_llm=True, retry_columns=columns).to_dict()
            replacements = {row['source_column']: row for row in fresh['mappings'] if row['source_column'] in columns}
            old = file.document
            merged = []
            for row in old['mappings']:
                replacement = replacements.get(row['source_column'])
                merged.append(replacement if replacement and (replacement.get('target_column') or not row.get('target_column')) else row)
            document = {**old, 'mappings': merged, 'llm': fresh['llm'], 'generated_at': fresh.get('generated_at')}
            document['summary'] = MappingResult.from_dict(document).summary()
        except Exception as exc:
            # Keep the previous document and continue processing the next file.
            document = {**file.document, 'llm': {**file.document.get('llm', {}),
                'error': f'AI retry could not finish ({type(exc).__name__}); previous mappings were kept.'}}
        with transaction.atomic():
            batch = batch_for(principal, batch_id, lock=True)
            if batch.active_operation_id != token:
                raise Conflict('A newer mapping operation owns this batch.')
            file.document, file.approved_document, file.status = document, {}, 'mapped'
            file.save(update_fields=['document', 'approved_document', 'status'])
            canonical_upload(file, batch, 'mapped')
            emit(batch, 'mapping', 'mapping.retry_file_completed',
                f'{file.original_name}: AI mapping retry saved; review the suggestions.' if not document['llm'].get('error') else
                f'{file.original_name}: AI retry failed or unavailable; existing suggestions and decisions were kept.',
                level='warning' if document['llm'].get('error') else 'success',
                metadata={'file_id': str(file.id), 'file_name': file.original_name,
                          'selected_columns': len(columns), 'llm_used': document['llm'].get('used', False)})
            from django.utils import timezone
            batch.operation_started_at = timezone.now()
            batch.save(update_fields=['operation_started_at', 'updated_at'])
    batch.refresh_from_db()
    return batch
