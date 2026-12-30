#!/bin/sh
# Worker entry point: applies pending migrations, then keeps the worker running.
# Only exit code 75 (the worker's own watchdog found the queue stopped) starts it
# again here, so recovery does not depend on the restart policy of the host. Any
# other exit ends the container with the same code.
WORKER="${UNO_WORKER_COMMAND:-node --import tsx src/workers/index.ts}"
MIGRATE="${UNO_MIGRATE_COMMAND:-node --import tsx scripts/migrate.ts}"

$MIGRATE || exit $?

child=""
stopping=""
stop() {
  stopping=1
  [ -n "$child" ] && kill -TERM "$child" 2>/dev/null
}
trap stop TERM INT

while :; do
  # The stop signal may arrive between workers, with no child to pass it to.
  [ -n "$stopping" ] && exit 143
  $WORKER &
  child=$!
  [ -n "$stopping" ] && kill -TERM "$child" 2>/dev/null
  wait "$child"
  code=$?
  # A signal interrupts `wait`; the worker is still closing.
  while [ -n "$stopping" ] && kill -0 "$child" 2>/dev/null; do
    wait "$child"
    code=$?
  done
  [ -n "$stopping" ] && exit "$code"
  [ "$code" -eq 75 ] || exit "$code"
  echo '{"event":"worker.restarting","reason":"watchdog"}'
  sleep "${UNO_WORKER_RESTART_DELAY_SECONDS:-5}"
done
