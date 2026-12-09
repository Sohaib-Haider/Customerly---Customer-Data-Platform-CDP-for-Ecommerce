import uuid

import django.db.models.deletion
from django.db import migrations, models


def enable_rls(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute('ALTER TABLE "ingestion_batch_jobs" ENABLE ROW LEVEL SECURITY')


def disable_rls(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute('ALTER TABLE "ingestion_batch_jobs" DISABLE ROW LEVEL SECURITY')


class Migration(migrations.Migration):
    dependencies = [("ingestion", "0003_batch_active_operation_id_batch_active_stage_and_more")]

    operations = [
        migrations.CreateModel(
            name="BatchJob",
            fields=[
                ("id", models.UUIDField(default=uuid.uuid4, editable=False, primary_key=True, serialize=False)),
                ("store_id", models.UUIDField()),
                ("requested_by", models.UUIDField()),
                ("kind", models.CharField(max_length=20)),
                ("payload", models.JSONField(default=dict)),
                ("status", models.CharField(default="queued", max_length=20)),
                ("attempts", models.PositiveIntegerField(default=0)),
                ("lease_token", models.UUIDField(null=True)),
                ("lease_until", models.DateTimeField(null=True)),
                ("error", models.CharField(default="", max_length=500)),
                ("result", models.JSONField(default=dict)),
                ("created_at", models.DateTimeField(auto_now_add=True)),
                ("started_at", models.DateTimeField(null=True)),
                ("finished_at", models.DateTimeField(null=True)),
                ("batch", models.ForeignKey(on_delete=django.db.models.deletion.CASCADE, related_name="batch_jobs",
                                            to="ingestion.batch")),
            ],
            options={
                "db_table": "ingestion_batch_jobs",
                "indexes": [models.Index(fields=["status", "lease_until"], name="idx_batch_job_claim")],
                "constraints": [models.UniqueConstraint(condition=models.Q(("status__in", ["queued", "running"])),
                                                        fields=("batch",), name="uq_batch_job_active")],
            },
        ),
        migrations.RunPython(enable_rls, disable_rls),
    ]
