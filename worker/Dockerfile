# DocQA worker image.
#
# Two stages:
#   build  - uv installs the locked dependencies and the worker into /app/.venv
#   final  - plain Python and that .venv (no uv, no build tools)
#
# Build:  docker build -t docqa-worker ./worker

ARG PYTHON_IMAGE=python:3.13-slim-bookworm

FROM ${PYTHON_IMAGE} AS build
COPY --from=ghcr.io/astral-sh/uv:0.13.10 /uv /bin/uv
WORKDIR /app
# Compile .py files now, so the worker doesn't do it on every start.
# Copy files into the .venv (not links into uv's cache, which won't be in the final image).
# Use the Python of this image; don't download another.
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=0
# Dependencies first, from the lock file, so a code change reuses this layer.
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-install-project
# Then the worker itself, installed as a normal package (not linked to src/).
COPY src ./src
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-editable

FROM ${PYTHON_IMAGE}
# A user without root rights to run the worker.
RUN useradd --create-home --uid 10001 worker
COPY --from=build /app/.venv /app/.venv
ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONUNBUFFERED=1
USER worker
# The worker finishes its current job when Docker sends SIGTERM (see __main__.py).
CMD ["docqa-worker"]
