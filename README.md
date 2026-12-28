# uksnap

**Start Linux in the browser from an already-booted state.**

[unkernel](https://github.com/pithings/unkernel) runs real Linux inside a browser tab. But every time you start something heavy on it, such as FastAPI, you have to wait. uksnap saves the whole memory of a Linux that has finished starting up, and resumes from there the next time.

Python written in your HTML runs on a real FastAPI, and code changes apply in under a second. There is no server and nothing to install.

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
- [Minimal example](https://uniras.github.io/uksnap/examples/minimal/)
- [Build an image](https://uniras.github.io/uksnap/build/)

uksnap is meant for Chrome and Edge 137 or later. unkernel also supports Firefox (153 or later) and Safari (27 or later), but uksnap has not been tested on them.

## Write FastAPI in HTML

```html
<script type="text/x-python" data-file="main.py">
from fastapi import FastAPI
app = FastAPI()

@app.get("/api/hello")
def hello():
    return {"hello": "from inside the browser"}
</script>

<script type="module">
import { fastapi } from "https://uniras.github.io/uksnap/fastapi.js";
fastapi({
  image: "https://uniras.github.io/uksnap/images/fastapi.erofs",
  snapshot: "https://uniras.github.io/uksnap/images/fastapi.snap",
  prefix: "/api/",
});
console.log(await (await fetch("/api/hello")).json());
</script>
```

- Only `fetch()` calls whose URL starts with `prefix` go to FastAPI inside Linux. To move to a real server, just delete `fastapi({...})`.
- A developer panel appears at the bottom of the page. Edit the Python and press `Ctrl+Enter` to apply it. Pass `panel: false` to hide the panel.
- You can add external files with `<script type="text/x-python" src="lib.py">`, or by dropping them onto the panel.
- A `uksnap:ready` event is sent to `document` (and reaches `window`) on startup and whenever the code is applied.

### Write the frontend in Python too

[PyScript](https://pyscript.net/) can run the frontend on MicroPython, which starts almost instantly. Its `fetch` reaches FastAPI in the same way. Load uksnap before PyScript, so that `fetch` is ready when your code starts:

```html
<script type="module">
import { fastapi } from "https://uniras.github.io/uksnap/fastapi.js";
fastapi({ /* same as above */ });
</script>
<script type="module" src="https://pyscript.net/releases/2026.7.3/core.js"></script>

<script type="mpy">
from pyscript import document, fetch

data = await (await fetch("/api/hello")).json()    # waits until FastAPI is ready
document.body.append(data["hello"])
</script>
```

### Saving

"Save state" in the panel saves the running Linux in the browser, including SQLite data and the code you applied. The page continues from there next time. If the Python in the HTML has changed since then, the HTML wins and only the data is kept.

- **Auto-save** can be switched on in the panel, and the choice is remembered for each page. Pass `autosave: true` to turn it on by default. It saves a few seconds after the last change. Each save writes the whole memory (about 94 MB for the FastAPI image), so it is off by default.
- **Leaving with unsaved changes** shows the browser's confirmation dialog.
- Changes are detected from requests other than `GET` and `HEAD`, and from edits to the code. Data changed in any other way, such as by a background task, is not noticed. In that case, call `save()` on the object that `fastapi()` resolves to.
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
3. Put a `Dockerfile` and a `setup.sh` in `images/<name>/` and push to `main` (example: [images/fastapi/](images/fastapi/)).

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
node tools/build.mjs images/fastapi
```

### In the browser

Paste a `Dockerfile` and a `setup.sh` into [build/](https://uniras.github.io/uksnap/build/). This needs neither Docker nor GitHub, but supports less.

- Supported instructions are `FROM` (single stage), `RUN`, `COPY <<EOF`, `ADD <URL>`, `ENV` and `WORKDIR`.
- `pip` and `npm` work. `apk` and `apt` do not, because their servers do not allow access from browsers.
- `FROM` can use images served by [unoci.dev](https://unoci.dev/), such as the official images on Docker Hub.

## How it works

- **Freezing**: the snapshot feature of unkernel saves the whole memory of Linux. Imported modules and running processes come back exactly as they were.
- **Applying changes by forking**: a Python process waits with FastAPI already imported. Every time you apply a change, it forks and the child runs your code, so the heavy imports are never repeated ([runners/uksnap_fastapi.py](runners/uksnap_fastapi.py)).
- **Storing in OPFS**: downloaded `.snap` files and saved states are kept inside the browser (OPFS). A `.snap` is downloaded again only when its contents change, not every time the site is deployed.

## Use it from a local HTML file

An HTML file opened by double-clicking (`file:///`) works too, as long as it loads uksnap from an `https://` address. You do not need a server. However, OPFS is not available there, so the `.snap` is downloaded every time and states cannot be saved.

## Limitations

- **Computation is slow.** Programs run on ARM64 emulation. Simple Python loops took 25 to 30 times as long as on Pyodide. uksnap is for prototyping and learning.
- **Files are large.** The FastAPI image is an 85 MB `.erofs` and a 19 MB `.snap`. Only the needed parts of the `.erofs` are read, so startup transfers about 9 MB of it.
- **Files must match.** A `.snap` only works with the `.erofs` it was made from and the same version of unkernel. Otherwise uksnap falls back to a normal boot.
- **Memory must be below 2 GB.** Browsers cannot resume anything larger.
- **There is no network access from inside.**
- **A `.snap` contains everything in memory.** Do not publish one made after entering passwords or private data.
- **Do not use it in production.** It is a prototyping tool.

## License

The uksnap code is under the [MIT license](LICENSE). The software it uses is listed in [THIRD-PARTY.md](THIRD-PARTY.md), and the contents of the published images in [images/README.md](images/README.md).
