"""Two kinds of failure, handled differently.

PermanentError: trying again can't help (a damaged PDF, an unsupported file,
a file with no text). The document is marked failed at once, with a message
the user can read.

Anything else (network errors, rate limits, the database restarting) is
treated as temporary: the job is retried later, and after the last retry it
goes to the dead-letter queue, where someone can look at it and replay it.
"""


class PermanentError(Exception):
    """A problem with the file itself. The message is shown to the user."""
