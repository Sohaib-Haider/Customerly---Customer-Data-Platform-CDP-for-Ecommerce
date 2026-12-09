"""Retry selected AI suggestions without resetting unrelated mappings/review."""
from .relationships import auto_links
from pathlib import Path
import tempfile

from django.db import transaction
from rest_framework.exceptions import ValidationError

from apps.mapping.mapper import flag_document_collisions, map_csv
from apps.mapping.models import MappingResult
from .activity import emit
from .compiler import read_file
from .services import (batch_for, canonical_upload, check_revision, writable, Conflict, mapping_checkpoint,
    mapping_state, progress_for_document, finalize_mapping_progress, settle_leftover_progress, has_failed_rows,
    unskip_retried)


def retry_mapping(principal, batch_id, revision, files, failed_only=False):
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        check_revision(batch, revision)
        writable(batch)
        state = mapping_state(batch, ignore_lease=True)
        if state['run_state'] != 'finished':
            raise Conflict('Wait for mapping to finish before retrying AI suggestions.'
                           if state['run_state'] == 'running' else 'Resume mapping first to finish unfinished columns.')
        if failed_only and not state['counts']['failed'] and not has_failed_rows(batch):
            raise Conflict('No failed files right now.')
        if batch.status not in {'mapped', 'reviewed', 'validated', 'validation_failed', 'mapping_failed'}:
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
            if failed_only:
                def failed(row):
                    if row.get('ai_outcome') and row['ai_outcome'] != 'not_run':
                        return row['ai_outcome'] == 'request_failed'
                    note = row.get('review_note') or ''
                    return (not row.get('target_column') and not row.get('target_table')
                        and not note.startswith(('pending:', 'unsupported_schema:'))
                        and (row.get('ai_attempts', 0) > 0 or note.startswith(('llm_error:', 'llm_unavailable:'))
                             or bool(file.document.get('llm', {}).get('error') and not file.document['llm']['error'].startswith('llm_skipped:'))))
                failures = {row['source_column'] for row in file.document.get('mappings', []) if failed(row)}
                columns = [name for name in columns if name in failures]
            saved = next((row for row in batch.review.get('files', []) if str(row['file_id']) == str(file.id)), {})
            # A saved Skip is a review decision, not a reason to hide a failed
            # AI retry. Keep approved/manual targets protected, but allow a
            # request_failed column to be retried even when it was skipped.
            protected = set(saved.get('approve', []))
            protected.update(row['source_column'] for row in saved.get('set_targets', []))
            if saved.get('approve_suggested') or saved.get('approve_exact'):
                protected.update(row['source_column'] for row in file.document['mappings']
                    if (saved.get('approve_suggested') and row.get('status') == 'suggested')
                    or (saved.get('approve_exact') and row.get('method') == 'exact'))
            columns = [name for name in columns if name not in protected]
            if columns:
                selections.append((file, columns))
        if not selections:
            raise ValidationError('No failed fields to retry.' if failed_only
                                  else 'No unapproved fields selected. Approved decisions are protected.')
        token = batch.active_operation_id
        # The batch only becomes mapped again once every selected file has settled
        # (see the end of this function); a crash mid-retry must not look finished.
        batch.status, batch.report = 'mapping', {}
        batch.revision += 1
        batch.save()
    for file, columns in selections:
        original_document = file.document
        previous_retries = {row['source_column']: int(row.get('retry_count', 0))
                            for row in original_document.get('mappings', [])}
        def retried(row):
            return {**row, 'retry_count': previous_retries.get(row['source_column'], 0) + 1}
        def checkpoint_retry(document):
            replacements = {row['source_column']: retried(row) for row in document['mappings']
                            if row['source_column'] in columns and row.get('ai_attempts', 0) > 0}
            merged = []
            for row in original_document['mappings']:
                replacement = replacements.get(row['source_column'])
                merged.append(replacement if replacement and (replacement.get('target_column') or not row.get('target_column')) else row)
            checkpoint = flag_document_collisions({**original_document, **{key: document[key] for key in ('llm', 'mapping_progress')}, 'mappings': merged})
            mapping_checkpoint(principal, batch_id, file, token, checkpoint)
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
                fresh = map_csv(path, use_llm=True, retry_columns=columns,
                    progress_callback=checkpoint_retry).to_dict()
            replacements = {row['source_column']: retried(row) for row in fresh['mappings'] if row['source_column'] in columns}
            old = original_document
            merged = []
            for row in old['mappings']:
                replacement = replacements.get(row['source_column'])
                merged.append(replacement if replacement and (replacement.get('target_column') or not row.get('target_column')) else row)
            document = flag_document_collisions({**old, 'mappings': merged, 'llm': fresh['llm'], 'generated_at': fresh.get('generated_at')})
            document = finalize_mapping_progress(document, progress_for_document(document))
            document['summary'] = MappingResult.from_dict(document).summary()
        except Exception as exc:
            # Restore the previous settled document (checkpoints may have replaced
            # its progress with this retry's queue) and continue with the next file.
            document = {**original_document, 'llm': {**original_document.get('llm', {}),
                'error': f'AI retry could not finish ({type(exc).__name__}); previous mappings were kept.'}}
            document = settle_leftover_progress(document) or document
        with transaction.atomic():
            batch = batch_for(principal, batch_id, lock=True)
            if batch.active_operation_id != token:
                raise Conflict('A newer mapping operation owns this batch.')
            failed = bool(document['llm'].get('error'))
            file.document, file.approved_document = document, {}
            file.document = {**document, 'links': auto_links(file)}  # links are part of mapping
            file.status = 'mapped'
            file.save(update_fields=['document', 'approved_document', 'status'])
            canonical_upload(file, batch, 'mapped')
            unskip_retried(batch, file, columns)
            emit(batch, 'mapping', 'mapping.retry_file_completed',
                f'{file.original_name}: AI mapping retry saved; review the suggestions.' if not document['llm'].get('error') else
                f'{file.original_name}: AI retry failed or unavailable; existing suggestions and decisions were kept.',
                level='warning' if document['llm'].get('error') else 'success',
                metadata={'file_id': str(file.id), 'file_name': file.original_name,
                          'selected_columns': len(columns), 'llm_used': document['llm'].get('used', False)})
            from django.utils import timezone
            batch.operation_started_at = timezone.now()
            batch.save(update_fields=['operation_started_at', 'updated_at'])
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        if batch.active_operation_id != token:
            raise Conflict('A newer mapping operation owns this batch.')
        batch.status = 'mapped' if not batch.files.exclude(status='mapped').exists() else 'mapping_failed'
        batch.save(update_fields=['status', 'updated_at'])
    batch.refresh_from_db()
    return batch
