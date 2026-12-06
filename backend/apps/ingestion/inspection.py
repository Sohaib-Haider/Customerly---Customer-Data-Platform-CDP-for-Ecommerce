"""Read-only issue scan of reviewed inputs; never runs cleaning or business writes."""
from django.db import transaction
from .compiler import read_file, selection, blank
from .services import batch_for, check_revision, writable, Conflict, mapping_state, reconcile_mapping_state
from .activity import emit


def inspect_batch(principal, batch_id, revision):
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        check_revision(batch, revision)
        writable(batch)
        reconcile_mapping_state(batch)
        run_state = mapping_state(batch)['run_state']
        if run_state == 'running':
            raise Conflict('Wait for mapping to finish before checking data issues.')
        if run_state == 'interrupted':
            raise Conflict('Resume mapping first to finish unfinished columns.')
        if not batch.review or batch.active_operation_id:
            raise Conflict('Finish mapping and review the selected columns before checking data issues.')
        decisions = {str(item['file_id']): item for item in batch.review['files']}
        files = list(batch.files.order_by('id'))
    totals = dict(rows=0, selected_columns=0, missing_cells=0, whitespace_cells=0,
                  duplicate_rows=0, duplicate_rows_to_remove=0, skipped_files=0)
    reports = []
    for file in files:
        options = decisions[str(file.id)]
        assignments, selected = selection(file, options)
        if not assignments:
            reports.append({'file_id': str(file.id), 'name': file.original_name, 'skipped': True})
            totals['skipped_files'] += 1
            continue
        rows = read_file(file)
        columns = sorted(selected)
        per_column = {column: {'missing_cells': 0, 'whitespace_cells': 0} for column in columns}
        seen, duplicates = set(), 0
        for row in rows:
            normalized = []
            for column in columns:
                value = row[column]
                if blank(value):
                    per_column[column]['missing_cells'] += 1
                if isinstance(value, str) and value != value.strip():
                    per_column[column]['whitespace_cells'] += 1
                normalized.append(None if blank(value) else value.strip())
            key = tuple(normalized)
            duplicates += int(key in seen)
            seen.add(key)
        report = {'file_id': str(file.id), 'name': file.original_name, 'skipped': False,
            'rows': len(rows), 'selected_columns': len(columns),
            'missing_cells': sum(item['missing_cells'] for item in per_column.values()),
            'whitespace_cells': sum(item['whitespace_cells'] for item in per_column.values()),
            'duplicate_rows': duplicates,
            'duplicate_rows_to_remove': duplicates if options.get('deduplicate') else 0,
            'deduplication_enabled': bool(options.get('deduplicate')), 'columns': per_column}
        reports.append(report)
        for key in totals:
            totals[key] += report.get(key, 0)
    summary = {'totals': totals, 'files': reports, 'notes': [
        'Only selected Import columns and explicit relationship/calculation inputs were scanned. No data was cleaned or imported.',
        'Blank cells are normalized to missing values. Automatic missing-value filling is not enabled in the current import path; required missing values may prevent saving.',
        'Formatting checks cover leading/trailing whitespace, which the existing import path trims. Invalid dates or numbers are validated during preprocessing, not automatically repaired.',
        'Exact repeated selected rows are removed only for files with duplicate removal enabled; otherwise they are preserved.'
    ]}
    with transaction.atomic():
        batch = batch_for(principal, batch_id, lock=True)
        check_revision(batch, revision)
        writable(batch)
        reconcile_mapping_state(batch)
        run_state = mapping_state(batch)['run_state']
        if run_state != 'finished':
            raise Conflict('Mapping changed while checking data issues; refresh and try again.')
        if batch.active_operation_id:
            raise Conflict('Another operation started; check the current selection again.')
        batch.report = {'issue_preview': summary, 'preview_revision': revision}
        batch.save(update_fields=['report', 'updated_at'])
        emit(batch, 'review', 'inspection.completed', 'Data issues checked. Waiting for Preprocess & import; no business data was saved.',
             metadata=totals)
    return batch
