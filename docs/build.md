# Building your own image

This page explains how to make the two files uksnap needs, without Docker.

| File | Made from | Contents |
| --- | --- | --- |
| `.erofs` | `Dockerfile` | the file system: what is installed |
| `.snap` | `setup.sh` | the memory of a Linux that has finished `setup.sh` |

They only work as a pair. Build both again whenever you change either source.

## Which way to choose

| | In the browser | With Node.js | With GitHub Actions |
| --- | --- | --- | --- |
| What you need | Chrome or Edge | Node.js 24.20 or later | a GitHub repository |
| `pip`, `npm` | yes | yes | yes |
| `apk`, `apt`, other downloads in `RUN` | no | yes | yes |
| `COPY` from your files | no (heredoc only) | yes | yes |
| Multi-stage builds | no | no | yes |
| Base images | those served by unoci.dev | any registry (`linux/arm64`) | any registry (`linux/arm64`) |
| Time for the Python image\* | about 3 minutes | about 3 minutes | about 1 minute |

\* On our development machine. `RUN` is executed on emulated ARM64 in the first two, so a slow computer needs longer.

GitHub Actions is covered in the [README](../README.md#with-github-actions).

## Writing setup.sh

The machine is frozen when `setup.sh` ends, so make it end when everything is ready:

```sh
set -e
node server.mts &
until wget -qO- http://127.0.0.1:3000/ 2>/dev/null; do kill -0 $!; sleep 0.2; done
```

1. Start the server in the background with `&`. It is frozen along with everything else.
2. Wait until it responds. This also gets first-request work out of the way.
3. `kill -0 $!` fails if the server has died, and `set -e` then stops the build.

`setup.sh` starts in the `WORKDIR` of the Dockerfile, has its `ENV`, and has no network access. `CMD` and `ENTRYPOINT` are ignored.

## In the browser

Open the [build page](https://uniras.github.io/uksnap/build/). Nothing is uploaded: the build runs on your computer.

1. Pick a template (FastAPI, Node + Hono, plain Python) and edit the `Dockerfile` and `setup.sh`.
2. Press **Build**. This makes the `.erofs`.
3. Press **Boot and freeze**. This makes the `.snap` and checks that it can be resumed.
4. Save both files with **Save .erofs** and **Save .snap**.

To change only `setup.sh` later, load the file with **Open .erofs** and start from step 3.

### It is not only for Python and Node.js

`pip` and `npm` are the only package managers that work, because their servers allow access from browsers. But anything already in the base image works too. This makes a PHP server:

```dockerfile
FROM php:8.4-cli-alpine
WORKDIR /srv
COPY <<EOF /srv/index.php
<?php
echo json_encode(["php" => PHP_VERSION]);
EOF
```

```sh
set -e
php -S 127.0.0.1:8000 &
until wget -qO- http://127.0.0.1:8000/ 2>/dev/null; do kill -0 $!; sleep 0.2; done
```

To add a single file from the web, use `ADD https://... /path`. The server must allow access from other origins (CORS).

[unoci.dev](https://unoci.dev/) serves the official images on Docker Hub and a selection of others. Very large images, such as `rust`, are refused.

## With Node.js on the command line

### Set up

1. Install [Node.js](https://nodejs.org/) 24.20 or later. Check it with `node --version`.
2. Get this repository with `git clone`, or with "Code > Download ZIP" on GitHub.
3. Open a terminal in that folder and run:

```sh
npm ci
```

Docker, WSL and administrator rights are not needed.

### Build

Put your files in `images/<name>/`. For example, `images/hono/`:

```dockerfile
# images/hono/Dockerfile
FROM node:24-alpine
WORKDIR /app
RUN apk add --no-cache jq
RUN npm init -y && npm install hono @hono/node-server
COPY images/hono/server.mts ./
LABEL uksnap.memory="768"
```

```ts
// images/hono/server.mts
import { serve } from "@hono/node-server";
import { Hono } from "hono";

const app = new Hono();
app.get("/", (c) => c.json({ message: "Hello from Hono" }));
serve({ fetch: app.fetch, port: 3000 });
```

```sh
# images/hono/setup.sh
set -e
node server.mts &
until wget -qO- http://127.0.0.1:3000/ 2>/dev/null; do kill -0 $!; sleep 0.2; done
```

Then run this in the folder of the repository:

```sh
node tools/build.mjs images/hono
```

You get `images/hono.erofs`, `images/hono.snap`, and `images/hono.packages.md`, a list of the software inside with its licenses. To put them elsewhere, add the path without an extension: `node tools/build.mjs images/hono out/my-app`.

- `COPY` paths start at the folder you run the command in, not at the Dockerfile.
- The machine has 512 MB of memory unless `LABEL uksnap.memory` says otherwise. It must be below 2000.
- If there is an `images/<name>/test.sh`, it runs inside Linux resumed from the `.snap`, and the command fails if the script does.
- Downloaded base images are kept in `.cache/`. You can delete that folder at any time. A base image is not updated until you do.

### Add packages to an image published with uksnap

Edit the `pip install` line in `images/python/Dockerfile`, or the `npm install` line in `images/node/Dockerfile`, then run:

```sh
node tools/build.mjs images/python
```

Pass the new files to `serve()`: `serve({ runtime: "python", image: "images/python.erofs", snapshot: "images/python.snap" })`.

## Using the files

Pass both files to `serve()` or `boot()`:

```js
import { boot } from "https://uniras.github.io/uksnap/uksnap.js";

const box = await boot({ image: "images/hono.erofs", snapshot: "images/hono.snap" });
const r = await box.fetch(3000, "/");
console.log(await r.json());
```

**On your computer**, serve the folder with a server that supports Range requests:

```sh
npx http-server -c-1 -p 8080
```

Python's `http.server` does not support them, so it cannot be used. With `serve()`, you can also open the HTML file directly and choose the two files in the panel.

**On the web**, the easiest way is to push `images/<name>/` to GitHub and let Actions build the files. They are often too large to upload to GitHub by hand. On another host, make sure it supports Range requests, and allows CORS if the page is on a different site.

## Troubleshooting

| Message | What to do |
| --- | --- |
| `COPY only supports heredocs` | In the browser, write the file as `COPY <<EOF /path`, or build with Node.js |
| `Multi-stage builds are not supported` | Build with GitHub Actions |
| `... not found in the build context` | `COPY` paths start at the folder you run the command in |
| `setup.sh did not finish within 15 minutes` | Start the server with `&` |
| `setup.sh failed` | The output above it shows the reason. Often the server stopped, or something tried to reach the network |
| `Could not use the snapshot` in the browser | The `.erofs` and `.snap` are from different builds. Use a matching pair |

## Running it from a USB drive

Everything can stay in one folder, so this also works from a USB drive, without installing anything on the computer:

1. Unpack the [zip version of Node.js](https://nodejs.org/en/download) and this repository on the drive.
2. Run `npm ci --cache .cache/npm` with that Node.js, so that npm keeps its cache on the drive too.
3. Build as described above.

In our test on Linux, nothing was written to the home directory, and the folder still worked after it was moved. We have not tested this on Windows.
