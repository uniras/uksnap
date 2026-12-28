#!/bin/sh
# Serves /app with PHP's built-in server. PHP reads the files on every request, so a reload only checks the syntax.
#   /run/uksnap/ready: created when ready
#   /run/uksnap/ctl  : write one line to check the files in /app
#   /run/uksnap/reply: the result (ready / failed)
#   /run/uksnap/log  : log output
RUN=/run/uksnap DIR=/opt/uksnap
mkdir -p $RUN /app
for f in ctl reply log; do mkfifo $RUN/$f; done
exec 3<>$RUN/ctl 4<>$RUN/log
cd /app
# Without opcache, or an edited file would be noticed only after a few seconds
php -d opcache.enable=0 -S 127.0.0.1:8000 -t /app $DIR/uksnap_php_router.php 2>&1 </dev/null 3<&- | while IFS= read -r line; do
  case $line in *" Accepted" | *" Closing" | *" preconnection") ;; *) echo "$line" ;; esac
done >&4 3<&- &
i=0
until php -r 'exit(@fsockopen("127.0.0.1", 8000) ? 0 : 1);'; do
  i=$((i + 1)); [ $i -gt 100 ] && { timeout 1 cat $RUN/log; exit 1; }
  sleep 0.1
done
touch $RUN/ready
while read -r line <&3; do
  if php $DIR/uksnap_php_check.php >&4 2>&1; then echo ready; else echo failed; fi >$RUN/reply
done
