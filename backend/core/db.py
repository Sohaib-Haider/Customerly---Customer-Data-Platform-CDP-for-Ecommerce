"""Connection hygiene for code that runs outside Django's request cycle.

Requests close their connections automatically. Workers, management commands and
background threads do not, so they use these helpers to never leave a session
open on Supabase (whose pooler has a small client limit).
"""

from contextlib import contextmanager

from django.db import close_old_connections, connections


def set_application_name(name):
    """Label this process's future connections in pg_stat_activity."""
    for alias in connections:
        settings = connections[alias].settings_dict
        if settings.get("ENGINE") == "django.db.backends.postgresql":
            settings.setdefault("OPTIONS", {})["application_name"] = name


@contextmanager
def db_connection():
    """Close stale connections before the block and this thread's connections after it."""
    close_old_connections()
    try:
        yield
    finally:
        connections.close_all()
