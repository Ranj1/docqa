#!/usr/bin/env bash
# Makes the .env file for a CI run. CI has no .env, because .env is never
# committed, so this starts from .env.example and changes three settings:
#
#   JWT_ACCESS_SECRET    a new random secret for every run
#   EMBEDDING_PROVIDER   fake: no Gemini calls, no API key needed
#   CHAT_PROVIDER        fake: the same for answers
#
# So CI needs no secrets at all. Starting from .env.example also checks that
# .env.example is complete: if a setting is missing there, CI fails.
set -euo pipefail

cd "$(dirname "$0")/../.."

cp .env.example .env
sed -i \
  -e "s/^JWT_ACCESS_SECRET=.*/JWT_ACCESS_SECRET=$(openssl rand -hex 32)/" \
  -e "s/^EMBEDDING_PROVIDER=.*/EMBEDDING_PROVIDER=fake/" \
  -e "s/^CHAT_PROVIDER=.*/CHAT_PROVIDER=fake/" \
  .env

# Stop here if a line wasn't found (for example, it was renamed in .env.example).
for setting in JWT_ACCESS_SECRET=. EMBEDDING_PROVIDER=fake CHAT_PROVIDER=fake; do
  if ! grep -q "^${setting}" .env; then
    echo "make-ci-env: couldn't set ${setting%%=*} in .env. Is it still in .env.example?" >&2
    exit 1
  fi
done

echo "Made .env from .env.example (fake AI providers, random JWT secret)."
