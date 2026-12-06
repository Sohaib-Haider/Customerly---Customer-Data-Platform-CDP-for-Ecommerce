"""Development-only request timing: duration and database round trips per API call.

Registered from ``config.settings.dev`` only. Each ``/api/`` and ``/health/``
request prints one line such as::

    [api] GET /api/ingestion/batches/<id>/status/ 200 84ms db=3

Counting uses ``connection.execute_wrapper`` so it works without DEBUG query
logging and records nothing about query parameters or response bodies.
"""

import sys
import time

from django.db import connection


class RequestTimingMiddleware:
    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if not (request.path.startswith('/api/') or request.path.startswith('/health')):
            return self.get_response(request)
        queries = [0]

        def count(execute, sql, params, many, context):
            queries[0] += 1
            return execute(sql, params, many, context)

        started = time.perf_counter()
        with connection.execute_wrapper(count):
            response = self.get_response(request)
        elapsed = (time.perf_counter() - started) * 1000
        size = len(response.content) if not getattr(response, 'streaming', False) else 0
        sys.stderr.write(f"[api] {request.method} {request.path} {response.status_code} "
                         f"{elapsed:.0f}ms db={queries[0]} {size}B\n")
        sys.stderr.flush()
        return response
