import os
import sys
import threading

from django.apps import AppConfig


class IngestionConfig(AppConfig):
    name = "apps.ingestion"
    verbose_name = "Upload ingestion"

    def ready(self):
        from django.conf import settings
        # Only the serving child of runserver (not its autoreload parent, tests or commands).
        if (getattr(settings, "INGESTION_WORKER_THREAD", False) and "runserver" in sys.argv
                and os.environ.get("RUN_MAIN") == "true"):
            from .background import worker_loop
            stopped = threading.Event()
            threading.Thread(target=worker_loop, args=(stopped,), name="ingestion-worker", daemon=True).start()
            # Audience preparation (churn, CLV): one thread per segment job.
            from apps.segments.services.jobs import worker_loop as audience_loop
            for index in range(2):
                threading.Thread(target=audience_loop, args=(stopped,), name=f"audience-worker-{index + 1}", daemon=True).start()
