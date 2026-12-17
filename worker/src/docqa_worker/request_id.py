"""The ID of the API request that queued the current job.

nginx gives every request an ID. The API logs it and puts it in the job,
and the worker adds it to every log line it writes for that job. So one
search for the ID finds the whole story: nginx, then the API, then the worker.
"""

from __future__ import annotations

import logging
import re
from contextvars import ContextVar

# The same rule as the API: letters, digits, "-", "_" and ".", up to 100.
VALID_REQUEST_ID = re.compile(r"[\w.-]{1,100}", re.ASCII)

# A ContextVar is like a global variable, but each job (asyncio task) has
# its own value. asyncio.to_thread() copies it into the processing thread.
current_request_id: ContextVar[str] = ContextVar("request_id", default="-")


class RequestIdFilter(logging.Filter):
    """Adds the current request ID to every log line ("-" outside a job)."""

    def filter(self, record: logging.LogRecord) -> bool:
        record.request_id = current_request_id.get()
        return True
