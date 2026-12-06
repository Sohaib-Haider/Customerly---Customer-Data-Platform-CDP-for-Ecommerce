"""Local development: credentials are optional until Supabase is available."""

from .base import *  # noqa: F403

DEBUG = True
SECRET_KEY = SECRET_KEY or "django-insecure-local-development-only"  # noqa: F405
ALLOWED_HOSTS = ALLOWED_HOSTS or ["localhost", "127.0.0.1", "[::1]"]  # noqa: F405
AUTH_COOKIE_SECURE = False  # local http://127.0.0.1 has no HTTPS

# Development only: print duration, database round trips and size for API calls.
MIDDLEWARE = ["core.timing.RequestTimingMiddleware", *MIDDLEWARE]  # noqa: F405
