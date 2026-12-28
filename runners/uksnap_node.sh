#!/bin/sh
# Watches over uksnap_node.mjs, which reloads the app inside one Node.js process (starting Node.js again would take seconds).
# If that process hangs or dies, it is replaced.
#   /run/uksnap/ready: created when ready
#   /run/uksnap/ctl  : write one line to reload /app/main.ts (or .mts .js .mjs .cjs)
#   /run/uksnap/reply: the result (ready / failed)
#   /run/uksnap/log  : log output
RUN=/run/uksnap
mkdir -p $RUN /app
for f in ctl reply log go done; do mkfifo $RUN/$f; done
exec 3<>$RUN/ctl 4<>$RUN/log 5<>$RUN/done 6<>$RUN/go
start() { NODE_NO_WARNINGS=1 node /opt/uksnap/uksnap_node.mjs </dev/null >&4 2>&4 3<&- 5<&- 6<&- & pid=$!; }

start
until [ -e $RUN/ready ]; do
  kill -0 $pid 2>/dev/null || { timeout 1 cat $RUN/log; exit 1; }
  sleep 0.1
done
while read -r line <&3; do
  kill -0 $pid 2>/dev/null || start
  echo go >&6
  if ! read -t 30 -r result <&5; then
    echo "No answer for 30 seconds. Restarting Node.js. Fix the code and apply it again" >&4
    kill -9 $pid 2>/dev/null; start; result=failed
  fi
  echo "$result" >$RUN/reply
done
