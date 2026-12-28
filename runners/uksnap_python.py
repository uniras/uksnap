# Keeps a Python process waiting with the heavy imports done, and forks it to run the app on every reload.
# `app` in /app/main.py can be an ASGI app (FastAPI, Starlette) or a WSGI app (Flask). Frameworks that are not installed are skipped.
#   /run/uksnap/ready: created when ready
#   /run/uksnap/ctl  : write one line with a random seed (hex) to restart `app` from /app/main.py
#   /run/uksnap/reply: the result (ready / failed)
#   /run/uksnap/log  : log output
# Named pipes are used so that the host can reattach after resuming from a snapshot.
import asyncio, fcntl, importlib, inspect, os, random, signal, sys, traceback

sys.dont_write_bytecode = True
RUN, APP, PORT = "/run/uksnap", "/app", 8000
os.makedirs(RUN, exist_ok=True)
os.makedirs(APP, exist_ok=True)
for name in ("ctl", "reply", "log"):
    os.mkfifo(f"{RUN}/{name}")
ctl = os.fdopen(os.open(f"{RUN}/ctl", os.O_RDWR), "r")

import json, sqlite3
for name in ("uvicorn", "uvicorn.loops.asyncio", "uvicorn.lifespan.on", "uvicorn.protocols.http.h11_impl", "uvicorn.protocols.websockets.auto",
             "pydantic", "fastapi", "fastapi.responses", "fastapi.staticfiles", "fastapi.templating", "python_multipart",
             "flask", "werkzeug.serving", "werkzeug.debug.tbtools", "jinja2", "jinja2.ext"):
    try: importlib.import_module(name)
    except (ImportError, AssertionError): pass


def warm_fastapi():
    import fastapi
    from pydantic import BaseModel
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


def warm_flask():
    import flask
    app = flask.Flask("warm")
    @app.post("/")
    def f(): return flask.render_template_string("{{ a }}", a=flask.request.form.get("a"))
    app.test_client().post("/", data={"a": "1"})


def reply(text):
    with open(f"{RUN}/reply", "w") as f: f.write(text)


def serve_asgi(app):
    import uvicorn
    class Server(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets)
            if self.started: started()
    Server(uvicorn.Config(app, host="127.0.0.1", port=PORT, loop="asyncio", http="h11")).run()


def serve_wsgi(app):
    import logging, werkzeug.serving
    from werkzeug.serving import make_server
    werkzeug.serving._log_add_style = False    # no color codes in the log
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    server = make_server("127.0.0.1", PORT, app, threaded=True)
    started()
    server.serve_forever()


def started():
    global replied
    replied = True
    reply("ready")


replied = False


def child(seed):
    with open("/dev/urandom", "wb") as f:      # mix in a seed, so that every resume gets different random numbers
        f.write(bytes.fromhex(seed)); f.flush()
        fcntl.ioctl(f, 0x5207)                 # RNDRESEEDCRNG
    random.seed()
    try:
        os.chdir(APP); sys.path.insert(0, APP)
        app = importlib.import_module("main").app
        asgi = inspect.iscoroutinefunction(app) or inspect.iscoroutinefunction(getattr(app, "__call__", None))
        (serve_asgi if asgi else serve_wsgi)(app)
    except BaseException:
        traceback.print_exc()
    sys.stdout.flush(); sys.stderr.flush()
    if not replied: reply("failed")
    os._exit(1)


for warm in (warm_fastapi, warm_flask):        # run an empty app once, to get first-call work out of the way
    try: warm()
    except ImportError: pass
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
