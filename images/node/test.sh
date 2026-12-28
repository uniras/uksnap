# Runs inside Linux resumed from the .snap. If it fails (non-zero exit code), nothing is published
set -e
try() { echo 00 >/run/uksnap/ctl; [ "$(cat /run/uksnap/reply)" = ready ]; wget -qO- http://127.0.0.1:8000/api/ping | grep -q "$1"; }
mkdir -p /app
cat > /app/main.ts <<'TS'
import { Hono } from "hono";
const app = new Hono();
app.get("/api/ping", (c) => c.json({ pong: "hono" as string }));
export default app;
TS
try hono
rm /app/main.ts
cat > /app/main.js <<'JS'
const express = require("express");
const app = express();
app.get("/api/ping", (req, res) => res.json({ pong: "express" }));
app.listen(3000);
JS
try express
