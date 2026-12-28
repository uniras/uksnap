# Runs inside Linux resumed from the .snap. If it fails (non-zero exit code), nothing is published
set -e
try() { echo 00 >/run/uksnap/ctl; [ "$(cat /run/uksnap/reply)" = ready ]; wget -qO- http://127.0.0.1:8000/api/ping | grep -q "$1"; }
mkdir -p /app
cat > /app/main.py <<'PY'
from fastapi import FastAPI
app = FastAPI()
@app.get("/api/ping")
def ping(): return {"pong": "fastapi"}
PY
try fastapi
cat > /app/main.py <<'PY'
from flask import Flask
app = Flask(__name__)
@app.get("/api/ping")
def ping(): return {"pong": "flask"}
PY
try flask
