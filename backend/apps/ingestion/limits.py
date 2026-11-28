"""Batch upload limits; per-file parsing limits remain shared with processing APIs."""
from core.api import MAX_BYTES, MAX_COLUMNS, MAX_ROWS

MAX_BATCH_FILES = 50
MAX_BATCH_BYTES = 100 * 1024 * 1024


def upload_limits():
    return {'max_files': MAX_BATCH_FILES, 'max_batch_bytes': MAX_BATCH_BYTES,
            'max_file_bytes': MAX_BYTES, 'max_rows_per_file': MAX_ROWS, 'max_columns': MAX_COLUMNS}
