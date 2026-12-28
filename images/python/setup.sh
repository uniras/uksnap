#!/bin/sh
# Runs once after the image boots. When it ends, the whole machine is frozen, memory included
set -e
python3 /opt/uksnap/uksnap_python.py &
# Wait until the frameworks are loaded (if it dies, kill -0 fails and the build stops here)
until [ -e /run/uksnap/ready ]; do kill -0 $!; sleep 0.2; done
