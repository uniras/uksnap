# Keeps a Python process waiting with the heavy imports done, and forks it to run the app on every reload.
# (Do not name this file fastapi.py: it would shadow the real fastapi.)
#   /run/uksnap/ready: created when ready
#   /run/uksnap/ctl  : write one line with a random seed (hex) to restart `app` from /app/main.py
#   /run/uksnap/reply: the result (ready / failed)
#   /run/uksnap/log  : log output
# Named pipes are used so that the host can reattach after resuming from a snapshot.
import asyncio, fcntl, importlib, os, random, signal, sys, traceback

sys.dont_write_bytecode = True
RUN, APP, PORT = "/run/uksnap", "/app", 8000
os.makedirs(RUN, exist_ok=True)
os.makedirs(APP, exist_ok=True)
for name in ("ctl", "reply", "log"):
    os.mkfifo(f"{RUN}/{name}")
ctl = os.fdopen(os.open(f"{RUN}/ctl", os.O_RDWR), "r")

import fastapi, uvicorn, json, sqlite3
import uvicorn.loops.asyncio, uvicorn.lifespan.on, uvicorn.protocols.http.h11_impl, uvicorn.protocols.websockets.auto
from pydantic import BaseModel
for name in ("jinja2", "python_multipart", "fastapi.responses", "fastapi.staticfiles", "fastapi.templating"):
    try: importlib.import_module(name)
    except (ImportError, AssertionError): pass


def warm():
    """Run an empty app once, to get first-call work out of the way"""
    app = fastapi.FastAPI()
    class M(BaseModel): a: int = 0
    @app.post("/")
    def f(m: M): return m
    async def go():
        async def receive(): return {"type": "http.request", "body": b'{"a":1}', "more_body": False}
        async def send(message): pass
        await app({"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "path": "/", "raw_path": b"/",
                   "query_string": b"", "root_path": "", "scheme": "http", "headers": [(b"content-type", b"application/json")],
                   "client": ("x", 1), "server": ("x", 1)}, receive, send)
    asyncio.run(go())


def reply(text):
    with open(f"{RUN}/reply", "w") as f: f.write(text)


def child(seed):
    server = None
    with open("/dev/urandom", "wb") as f:      # mix in a seed, so that every resume gets different random numbers
        f.write(bytes.fromhex(seed)); f.flush()
        fcntl.ioctl(f, 0x5207)                 # RNDRESEEDCRNG
    random.seed()

    class Server(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets)
            if self.started: reply("ready")
    try:
        os.chdir(APP); sys.path.insert(0, APP)
        app = importlib.import_module("main").app
        server = Server(uvicorn.Config(app, host="127.0.0.1", port=PORT, loop="asyncio", http="h11"))
        server.run()
    except BaseException:
        traceback.print_exc()
    sys.stdout.flush(); sys.stderr.flush()
    if not server or not server.started: reply("failed")
    os._exit(1)


try: warm()
except Exception: traceback.print_exc()

# Errors up to here go to the launcher's output; from here on, output goes to the pipe
sys.stdout.flush(); sys.stderr.flush()
out = os.open(f"{RUN}/log", os.O_RDWR)
os.dup2(out, 1); os.dup2(out, 2)
sys.stdout.reconfigure(line_buffering=True)
open(f"{RUN}/ready", "w").close()

pid = 0
while line := ctl.readline():
    if pid:
        try: os.kill(pid, signal.SIGKILL)
        except ProcessLookupError: pass
        os.waitpid(pid, 0)
    pid = os.fork()
    if not pid: child(line.strip())
