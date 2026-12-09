"""Read-only issue scan of reviewed inputs; never runs cleaning or business writes.

Links are settled during mapping (see relationships.auto_links), so the scan
only counts blank cells, extra spaces and repeated rows.
"""
from .compiler import read_file, selection, blank


def scan_batch(batch):
    """First stage of preprocessing: count issues in the reviewed inputs. Read-only."""
    decisions = {str(item['file_id']): item for item in batch.review['files']}
    totals = dict(rows=0, selected_columns=0, missing_cells=0, whitespace_cells=0,
                  duplicate_rows=0, skipped_files=0)
    reports = []
    for file in batch.files.order_by('id'):
        assignments, selected = selection(file, decisions[str(file.id)])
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
            'duplicate_rows': duplicates, 'columns': per_column}
        reports.append(report)
        for key in totals:
            totals[key] += report.get(key, 0)
    return {'totals': totals, 'files': reports}
