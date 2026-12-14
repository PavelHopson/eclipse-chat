#!/usr/bin/env bash
# Run in a disposable CI workspace. No application or production database is used.
set -euo pipefail
cd "$(dirname "$0")/../.."

node --test \
  deploy/scripts/auth-session-race.test.mjs \
  deploy/scripts/chat-reload-scope.test.mjs \
  deploy/scripts/client-update-draft.test.mjs \
  deploy/scripts/client-update-gate.test.mjs \
  deploy/scripts/client-update-voice-safety.test.mjs

# The HTTP gate test requires this exact local endpoint and modifies its schema.
# Start a fresh cluster first. A port conflict must fail before any SQL runs.
pgbin="$(pg_config --bindir)"
work="$(mktemp -d "${RUNNER_TEMP:?}/chat-auth.XXXXXXXX")"
data="$work/data"
stop_cluster() {
  if [[ -f "$data/postmaster.pid" ]]; then
    "$pgbin/pg_ctl" -D "$data" -w -m fast stop
  fi
}
trap stop_cluster EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
"$pgbin/initdb" -D "$data" -U postgres --auth=trust --encoding=UTF8 --locale=C --no-sync
printf "%s\n" "unix_socket_directories = ''" >> "$data/postgresql.conf"
"$pgbin/pg_ctl" -D "$data" -w -l "$work/postgres.log" \
  -o "-h 127.0.0.1 -p 55449" start
printf 'Isolated PostgreSQL pid=%s port=55449 dir=%s\n' "$(head -n 1 "$data/postmaster.pid")" "$work"
"$pgbin/createdb" -h 127.0.0.1 -p 55449 -U postgres eclipse_gate_qa

export DATABASE_URL='postgresql://postgres@127.0.0.1:55449/eclipse_gate_qa?schema=public'
export DIRECT_URL="$DATABASE_URL"
node node_modules/prisma/build/index.js db push --skip-generate --schema apps/server/prisma/schema.prisma
NODE_ENV=test AUTH_GATE_TEST_DB=1 AUTH_PROTOCOL_V2_REQUIRED=true \
  node --test --test-reporter=tap deploy/scripts/auth-gate-postgres.test.mjs | tee "$work/gate.tap"
grep -Eq '^# pass 1[[:space:]]*$' "$work/gate.tap"
grep -Eq '^# skipped 0[[:space:]]*$' "$work/gate.tap"
