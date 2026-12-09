import threading

from django.core.management.base import BaseCommand

from apps.ingestion.background import work_once, worker_loop
from core.db import db_connection, set_application_name


class Command(BaseCommand):
    help = ("Run queued batch jobs (mapping, preprocessing, saving). Use --watch to keep running as a worker. "
            "Audience predictions run from Prepare audiences (process_segment_jobs).")

    def add_arguments(self, parser):
        parser.add_argument("--watch", action="store_true")

    def handle(self, *args, **options):
        set_application_name("customerly-worker")
        if options["watch"]:
            self.stdout.write("Batch-job worker started. Press Ctrl+C to stop.")
            stopped = threading.Event()
            try:
                worker_loop(stopped)
            except KeyboardInterrupt:
                stopped.set()
            return
        with db_connection():
            jobs = 0
            while work_once():
                jobs += 1
        self.stdout.write(f"Processed {jobs} batch jobs.")
