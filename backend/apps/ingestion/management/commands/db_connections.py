from django.core.management.base import BaseCommand
from django.db import connection


class Command(BaseCommand):
    help = "List this database's open connections; --close-idle ends idle Customerly sessions."

    def add_arguments(self, parser):
        parser.add_argument("--close-idle", action="store_true",
                            help="End idle sessions opened by Customerly (application_name customerly-*).")
        parser.add_argument("--idle-seconds", type=int, default=60)

    def handle(self, *args, **options):
        with connection.cursor() as cursor:
            cursor.execute(
                """SELECT pid, COALESCE(NULLIF(application_name, ''), '(unnamed)'), state,
                          EXTRACT(EPOCH FROM now() - COALESCE(state_change, backend_start))::int
                   FROM pg_stat_activity
                   WHERE datname = current_database() AND pid <> pg_backend_pid()
                   ORDER BY 2, 1""")
            rows = cursor.fetchall()
            self.stdout.write(f"{len(rows)} other connection(s):")
            for pid, name, state, seconds in rows:
                self.stdout.write(f"  pid {pid:<8} {name:<28} {state or '-':<22} {seconds}s")
            if options["close_idle"]:
                cursor.execute(
                    """SELECT pid, pg_terminate_backend(pid) FROM pg_stat_activity
                       WHERE datname = current_database() AND pid <> pg_backend_pid()
                         AND application_name LIKE 'customerly-%%' AND state = 'idle'
                         AND now() - state_change > make_interval(secs => %s)""",
                    [options["idle_seconds"]])
                closed = [pid for pid, ok in cursor.fetchall() if ok]
                self.stdout.write(f"Closed {len(closed)} idle Customerly connection(s).")
