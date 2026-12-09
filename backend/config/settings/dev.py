"""Local development: credentials are optional until Supabase is available."""

from .base import *  # noqa: F403

DEBUG = True
SECRET_KEY = SECRET_KEY or "django-insecure-local-development-only"  # noqa: F405
ALLOWED_HOSTS = ALLOWED_HOSTS or ["localhost", "127.0.0.1", "[::1]"]  # noqa: F405
AUTH_COOKIE_SECURE = False  # local http://127.0.0.1 has no HTTPS

# Development only: print duration, database round trips and size for API calls.
MIDDLEWARE = ["core.timing.RequestTimingMiddleware", *MIDDLEWARE]  # noqa: F405

# Development: `manage.py runserver` also runs the batch-job worker in a thread,
# so mapping/preprocessing/saving keep running without a second terminal.
# Set INGESTION_WORKER_THREAD=false when running process_ingestion_jobs separately.
INGESTION_WORKER_THREAD = os.getenv("INGESTION_WORKER_THREAD", "true").lower() == "true"  # noqa: F405
