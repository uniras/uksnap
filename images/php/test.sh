# Runs inside Linux resumed from the .snap. If it fails (non-zero exit code), nothing is published
set -e
mkdir -p /app
echo '<?php echo json_encode(["pong" => $_SERVER["REQUEST_URI"]]);' > /app/index.php
echo 00 >/run/uksnap/ctl; [ "$(cat /run/uksnap/reply)" = ready ]
wget -qO- http://127.0.0.1:8000/api/ping | grep -q ping
