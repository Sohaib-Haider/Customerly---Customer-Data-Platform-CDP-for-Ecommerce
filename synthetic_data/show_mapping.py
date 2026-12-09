from apps.ingestion.models import Batch
b = Batch.objects.order_by('-created_at').first()
print('BATCH', str(b.id)[:8], b.status, 'errors:', (b.report or {}).get('errors'))
saved = {str(f['file_id']): f for f in (b.review or {}).get('files', [])}
for f in b.files.order_by('original_name'):
    s = saved.get(str(f.id), {})
    over = {r['source_column']: f"{r.get('target_table')}.{r.get('target_column')}" for r in s.get('set_targets', [])}
    rejected = set(s.get('reject', []))
    print('\n==', f.original_name, '| links:', [l.get('field') or l for l in (f.document.get('links') or {}).get('links', [])][:6])
    for r in f.document.get('mappings', []):
        c = r['source_column']; t = over.get(c) or f"{r.get('target_table') or '-'}.{r.get('target_column') or '-'}"
        print(f"  {c:<30} -> {t:<42} {'SKIP' if c in rejected else ''}")
