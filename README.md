# uksnap

**Start Linux in the browser from an already-booted state.**

[unkernel](https://github.com/pithings/unkernel) runs real Linux inside a browser tab. But every time you start something heavy on it, such as FastAPI, you have to wait. uksnap saves the whole memory of a Linux that has finished starting up, and resumes from there the next time.

Python, TypeScript or PHP written in your HTML runs on real FastAPI, Hono or PHP, and code changes apply in about a second or less. You can edit the frontend in the same place. There is no server and nothing to install.

## How fast is it?

Time until FastAPI is ready to use:

| | Laptop with 2 threads and 8 GB (Edge) | Development machine (Chromium) |
| --- | --- | --- |
| Normal boot | 60.2 s | 21.9 s |
| Resume from a snapshot | **2.4 s** | 0.9 s |
| Apply a code change | **0.5 s** | 0.2 s |

The laptop is a low-end model with Intel HD Graphics 610. These times are measured with the files already downloaded; the first visit also has to download them.

## Try it

- [FastAPI memo pad](https://uniras.github.io/uksnap/examples/fastapi/)
- [To-do list in Python only](https://uniras.github.io/uksnap/examples/micropython/): the frontend is MicroPython (PyScript), the backend is FastAPI
- [Brick breaker](https://uniras.github.io/uksnap/examples/game/): a game in MicroPython, with achievements judged and recorded by FastAPI
- [Bookmarks](https://uniras.github.io/uksnap/examples/hono/): TypeScript on Hono and Node.js
- [Guestbook](https://uniras.github.io/uksnap/examples/php/): PHP with htmx, using sessions and redirects
- [Minimal example](https://uniras.github.io/uksnap/examples/minimal/)
- [Build an image](https://uniras.github.io/uksnap/build/)

uksnap is meant for Chrome and Edge 137 or later. unkernel also supports Firefox (153 or later) and Safari (27 or later), but uksnap has not been tested on them.

## Write a backend in HTML

```html
<script type="text/x-python" data-file="main.py">
from fastapi import FastAPI
app = FastAPI()

@app.get("/api/hello")
def hello():
    return {"hello": "from inside the browser"}
</script>

<script type="module">
import { serve } from "https://uniras.github.io/uksnap/serve.js";
serve({ runtime: "python", prefix: "/api/" });
console.log(await (await fetch("/api/hello")).json());
</script>
```

| `runtime` | Main file | What it runs |
| --- | --- | --- |
| `"python"` | `main.py` | `app`, made with FastAPI or Flask (or any other ASGI or WSGI app) |
| `"node"` | `main.ts` or `main.js` | the default export, made with Hono or Express, or an app that calls `app.listen()` |
| `"php"` | `index.php` | plain PHP. Paths that are not files go to `index.php` |

- Only `fetch()` calls whose URL starts with `prefix` go to the backend. Cookies and redirects work as they do with a real server. To move to one, just delete `serve({...})`.
- Any `type` that the browser does not run is fine if there is a `data-file`, so you can choose one that your editor highlights, such as `text/typescript`. Other files, such as templates, work the same way: `<script type="text/x-uksnap" data-file="templates/page.html">`.
- You can add external files with `<script type="text/x-python" src="lib.py">`, or by dropping them onto the panel.
- A developer panel appears at the bottom of the page. Edit the code and press `Ctrl+Enter` to apply it. Pass `panel: false` to hide the panel.
- A `uksnap:ready` event is sent to `document` (and reaches `window`) on startup and whenever the code is applied.
- TypeScript is run by removing the types, so `enum` and other syntax that needs compiling does not work.
- `fastapi({...})` from `fastapi.js` is the same as `serve({ runtime: "python", ... })`.

### Edit the page too

The "Page" tab in the panel holds the rest of the HTML: the markup, the CSS and the scripts, whatever they are written in (JavaScript, MicroPython, htmx attributes). Applying it rebuilds only the page. Linux keeps running, so the data stays as it is.

- "Save state" and auto-save keep your edits to the page as well, and "Save HTML" writes them into the file together with the backend.
- An edited page runs in an iframe that covers the original one, so it always starts clean, without old timers or event listeners. JavaScript errors in it appear in the log.
- Only what is written in the HTML can be edited. For a file loaded with `<script src="app.js">`, move the code into the page.
- If you change the options of `serve({...})`, only `prefix` takes effect when you apply. For the others, use "Save HTML" and open the new file.

### Commands

The line under the log runs shell commands in `/app`, such as `python manage.py startapp blog`. Text files that a command creates or changes appear in the panel, so you can edit them and keep them with "Save HTML".

To run something every time before the backend starts, use `before`:

```js
serve({ runtime: "python", prefix: "/api/", before: "python prepare.py" });
```

Commands of large frameworks are slow, because they load the framework from scratch each time (8 to 10 seconds for Django on our development machine). Run those from the panel when you need them, rather than in `before`.

### htmx

[htmx 4](https://four.htmx.org/) uses `fetch()`, so it works without any setup. Load it after uksnap. The [guestbook](examples/php/index.html) is an example.

### Other frameworks

Django (with Django REST framework) also works, as an API, on an image that has it installed. Frameworks that need more than an API, such as those that show whole pages at their own URLs, are not supported. To use your own image or another language, see [docs/runtimes.md](docs/runtimes.md).

### Write the frontend in Python too

[PyScript](https://pyscript.net/) can run the frontend on MicroPython, which starts almost instantly. Its `fetch` reaches the backend in the same way. Load uksnap before PyScript, so that `fetch` is ready when your code starts:

```html
<script type="module">
import { serve } from "https://uniras.github.io/uksnap/serve.js";
serve({ runtime: "python", prefix: "/api/" });
</script>
<script type="module" src="https://pyscript.net/releases/2026.7.3/core.js"></script>

<script type="mpy">
from pyscript import document, fetch

data = await (await fetch("/api/hello")).json()    # waits until the backend is ready
document.body.append(data["hello"])
</script>
```

### Saving

"Save state" in the panel saves the running Linux in the browser, including SQLite data, cookies and the code you applied, along with your edits to the page. Everything continues from there next time. If the code in the HTML has changed since then, the HTML wins and only the data is kept. This is checked separately for the backend and the page.

- **Auto-save** can be switched on in the panel, and the choice is remembered for each page. Pass `autosave: true` to turn it on by default. It saves a few seconds after the last change. Each save writes the whole memory (about 100 MB for the Python image), so it is off by default. When only the page has changed, just the page is saved, which is instant.
- **Leaving with unsaved changes** shows the browser's confirmation dialog.
- Changes are detected from requests other than `GET` and `HEAD`, new cookies, commands, and edits to the code or the page. Data changed in any other way, such as by a background task, is not noticed. In that case, call `save()` on the object that `serve()` resolves to.
- With `panel: false`, the confirmation only appears when `autosave` is on.
- If the page is open in several tabs, the last save wins.

## Run something else

```js
import { boot } from "https://uniras.github.io/uksnap/uksnap.js";

const box = await boot({
  image: "hono.erofs",
  snapshot: "hono.snap",
  // Called only when there is no usable .snap
  start: (box) => box.sh("cd /app; setsid node server.mts </dev/null >/tmp/log 2>&1 &"),
});
await box.sh("uname -a");             // run a command
await box.put("/tmp/a.txt", "hello"); // write a file
await box.fetch(3000, "/");           // call an HTTP server inside
await box.save();                     // save the state in the browser; the next boot() starts from it
await box.snapshot();                 // get the state as a .snap (Blob)
```

`boot()` with no arguments starts a minimal environment (busybox) without an image.

## Build an image

You need two files:

- `Dockerfile`: what to install. It becomes the `.erofs` (the file system).
- `setup.sh`: what to do inside the booted Linux. **The machine is frozen when this script ends**, and that becomes the `.snap` (the memory).

For a Node.js server, for example, `setup.sh` looks like this:

```sh
set -e
node server.mjs &
until wget -qO- http://127.0.0.1:3000/ 2>/dev/null; do kill -0 $!; sleep 0.2; done
```

- Start servers in the background with `&`, and wait until they are ready before the script ends. Whatever is running in the background is frozen along with everything else. `kill -0 $!` stops the build if the server dies.
- Opening a page while you wait also makes the first request after resuming fast.
- If the script ends with a non-zero exit code, or does not end within 15 minutes, the build fails and no `.snap` is made.
- The script runs as root with the `ENV` and `WORKDIR` of the Dockerfile. `CMD` and `ENTRYPOINT` are not used.
- There is no network access. Install everything in the Dockerfile.
- Without a `setup.sh`, the machine is frozen right after boot.

You can build with GitHub Actions, with Node.js on the command line, or in the browser. [docs/build.md](docs/build.md) explains the last two step by step.

### With GitHub Actions

1. Fork this repository and enable workflows in the Actions tab.
2. Set Settings > Pages > Source to "GitHub Actions".
3. Put a `Dockerfile` and a `setup.sh` in `images/<name>/` and push to `main` (example: [images/python/](images/python/)).

[The workflow](.github/workflows/pages.yml) builds and publishes everything, and you get `https://<user>.github.io/uksnap/images/<name>.erofs` and `.snap`. It builds with real Docker, so `apk`, `apt`, `COPY` and multi-stage builds all work.

- `COPY` paths start at the root of the repository, as in `COPY images/<name>/server.py /app/`.
- The machine has 512 MB of memory. To change it, add a line such as `LABEL uksnap.memory="768"` to the Dockerfile.
- If there is an `images/<name>/test.sh`, it runs inside Linux resumed from the `.snap`. If it fails, nothing is published.
- The built files are not committed to git. They are reused until something in `images/`, `runners/` or `tools/`, `setup.js` or `package-lock.json` changes. To update the software inside, choose "Run workflow" in the Actions tab and tick the rebuild option.
- The `.snap` is public. Do not put secrets into the build.

### With Node.js

With Node.js 24.20 or later, you can build on your own computer. Docker is not needed, and `apk`, `apt` and `COPY` work. Multi-stage builds do not.

```sh
npm ci
node tools/build.mjs images/python
```

### In the browser

Paste a `Dockerfile` and a `setup.sh` into [build/](https://uniras.github.io/uksnap/build/). This needs neither Docker nor GitHub, but supports less.

- Supported instructions are `FROM` (single stage), `RUN`, `COPY <<EOF`, `ADD <URL>`, `ENV` and `WORKDIR`.
- `pip` and `npm` work. `apk` and `apt` do not, because their servers do not allow access from browsers.
- `FROM` can use images served by [unoci.dev](https://unoci.dev/), such as the official images on Docker Hub.

## How it works

- **Freezing**: the snapshot feature of unkernel saves the whole memory of Linux. Imported modules and running processes come back exactly as they were.
- **Applying changes without restarting**: a Python process waits with the frameworks already imported, and forks for every version of your code. Node.js reloads only the modules in `/app`, and PHP reads the files on every request anyway ([runners/](runners/)).
- **Storing in OPFS**: downloaded `.snap` files and saved states are kept inside the browser (OPFS). A `.snap` is downloaded again only when its contents change, not every time the site is deployed.

## Use it from a local HTML file

An HTML file opened by double-clicking (`file:///`) works too, as long as it loads uksnap from an `https://` address. You do not need a server. However, OPFS is not available there, so the `.snap` is downloaded every time and states cannot be saved.

## Limitations

- **Computation is slow.** Programs run on ARM64 emulation. Simple Python loops took 25 to 30 times as long as on Pyodide. uksnap is for prototyping and learning.
- **Files are large.** The Python image is an 88 MB `.erofs` and a 20 MB `.snap`; Node.js is 154 MB and 36 MB, and PHP 106 MB and 10 MB. Only the needed parts of the `.erofs` are read.
- **Files must match.** A `.snap` only works with the `.erofs` it was made from and the same version of unkernel. Otherwise uksnap falls back to a normal boot.
- **Memory must be below 2 GB.** Browsers cannot resume anything larger.
- **There is no network access from inside.**
- **A `.snap` contains everything in memory.** Do not publish one made after entering passwords or private data.
- **Do not use it in production.** It is a prototyping tool.

## License

The uksnap code is under the [MIT license](LICENSE). The software it uses is listed in [THIRD-PARTY.md](THIRD-PARTY.md), and the contents of the published images in [images/README.md](images/README.md).
