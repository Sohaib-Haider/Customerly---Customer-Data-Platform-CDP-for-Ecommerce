"""Predictions no longer run at save time: saved batches waiting on them are complete."""
from django.db import migrations


def settle(apps, schema_editor):
    apps.get_model("ingestion", "Batch").objects.filter(
        status__in=["segments_pending", "segments_failed"]).update(status="completed")


class Migration(migrations.Migration):
    dependencies = [("ingestion", "0004_batchjob")]
    operations = [migrations.RunPython(settle, migrations.RunPython.noop)]
