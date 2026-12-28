// uksnap: start unkernel (Linux in WASM) from an already-booted state
// MIT License
import { createKernel, checkSupport, BaseDisk, DistroDisk, encodeSnapshot, decodeSnapshot, fetchOver } from "https://cdn.jsdelivr.net/npm/unkernel@0.3.0-261211-8c60aa6/dist/web.mjs";

export const nativeFetch = globalThis.fetch.bind(globalThis);
const MB = 1048576;

// --- OPFS (available on https and localhost; null on file:///) ---
async function opfs() {
  try { return await (await navigator.storage.getDirectory()).getDirectoryHandle("uksnap", { create: true }); }
  catch { return null; }
}
const slot = (name) => encodeURIComponent(name).slice(-200);
// Each entry has a data file (".a" or ".b") and a ".json" that says which one is current.
// New data goes to the other file and the .json is switched last, so an interrupted save leaves the previous one intact
async function current(dir, name) {
  try { return JSON.parse(await (await (await dir.getFileHandle(slot(name) + ".json")).getFile()).text()); }
  catch { return null; }
}
async function forget(dir, name) { for (const end of [".json", ".a", ".b", ""]) await dir.removeEntry(slot(name) + end).catch(() => {}); }
async function keep(dir, name, stream, meta) {
  return navigator.locks.request("uksnap:" + name, async () => {
    const old = (await current(dir, name))?.end, end = old === ".a" ? ".b" : ".a";
    const data = await dir.getFileHandle(slot(name) + end, { create: true });
    await stream.pipeTo(await data.createWritable());
    const file = await data.getFile();
    const w = await (await dir.getFileHandle(slot(name) + ".json", { create: true })).createWritable();
    await w.write(JSON.stringify({ ...meta, end, size: file.size }));
    await w.close();
    for (const other of [".a", ".b", ""]) if (other !== end) await dir.removeEntry(slot(name) + other).catch(() => {});
    return file;
  });
}
async function kept(dir, name) {
  try {
    const meta = await current(dir, name);
    const file = await (await dir.getFileHandle(slot(name) + (meta.end ?? ""))).getFile();
    return file.size === meta.size ? { file, meta } : null;
  } catch { return null; }
}

// --- Range requests ---
// Content-Range is hidden from other origins on hosts such as GitHub Pages, so the size comes from Content-Length instead.
// A plain HEAD would not do: it can report the size after compression.
// no-store matters: an aborted response left in the HTTP cache can break the full download that follows
async function sizeOf(url) {
  const stop = new AbortController();
  const r = await nativeFetch(url, { headers: { range: "bytes=0-" }, cache: "no-store", signal: stop.signal });
  const out = { status: r.status, size: r.status === 206 ? Number(r.headers.get("content-length")) : 0, open: !!r.headers.get("content-range") };
  stop.abort();
  return out;
}
async function readRange(url, o, n, init) {
  const r = await nativeFetch(url, { ...init, headers: { range: `bytes=${o}-${o + n - 1}` } });
  if (r.status !== 206) { r.body?.cancel(); throw new Error(`Cannot read ${url} (HTTP ${r.status})`); }
  return new Uint8Array(await r.arrayBuffer());
}
// Reads in 512 KB pieces and keeps them in memory
function pieces(url, size) {
  const PIECE = 512 * 1024, have = new Map();
  const piece = (i) => {
    if (!have.has(i)) have.set(i, readRange(url, i * PIECE, Math.min(PIECE, size - i * PIECE)).catch((e) => { have.delete(i); throw e; }));
    return have.get(i);
  };
  return async (o, n) => {
    const out = new Uint8Array(Math.max(0, Math.min(n, size - o))), first = Math.floor(o / PIECE);
    const parts = await Promise.all(Array.from({ length: out.length ? Math.floor((o + out.length - 1) / PIECE) - first + 1 : 0 }, (_, k) => piece(first + k)));
    parts.forEach((p, k) => {
      const at = (first + k) * PIECE - o;               // where this piece starts in the output
      out.set(p.subarray(Math.max(0, -at), out.length - at), Math.max(0, at));
    });
    return out;
  };
}

// --- Images ---
// Image ID: hash of the first 1 MB, the last 1 MB and the size. Same value whether opened as a file or by URL
async function imageId(size, read) {
  const n = Math.min(MB, size), a = await read(0, n), b = await read(size - n, n);
  const all = new Uint8Array(a.length + b.length + 8);
  all.set(a); all.set(b, a.length);
  new DataView(all.buffer).setFloat64(a.length + b.length, size);
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", all))].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function openImage(source) {
  if (!source) return {};                             // no image = the minimal environment bundled with unkernel (busybox)
  if (source instanceof Blob) {
    const read = async (o, n) => new Uint8Array(await source.slice(o, o + n).arrayBuffer());
    const id = await imageId(source.size, read);
    return { worker: false, distro: await DistroDisk.open(new BaseDisk({ size: source.size, identity: id, read }), { sha256: id }) };
  }
  const { status, size, open } = await sizeOf(source);
  if (!size) throw new Error(status === 200 ? "The server hosting the image does not support Range requests" : `Cannot read the image (HTTP ${status})`);
  if (open) return { distro: { kind: "http", url: source, ignoreValidator: true, sha256: await imageId(size, (o, n) => readRange(source, o, n)) } };
  // unkernel needs Content-Range to read the image by itself, so read it here instead
  const read = pieces(source, size), id = await imageId(size, read);
  return { worker: false, distro: await DistroDisk.open(new BaseDisk({ size, identity: id, read }), { sha256: id }) };
}

// --- Snapshots ---
async function readSnapshot(blob) {
  const [a, b] = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (a === 0x1f && b === 0x8b) blob = await new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).blob();
  return decodeSnapshot(new Uint8Array(await blob.arrayBuffer()));
}
// Identifies the published version by its contents: a gzip file ends with the checksum and size of the data in it.
// ETag and Last-Modified are only a fallback, because GitHub Pages changes them for every file on every deployment
async function versionOf(url) {
  try {
    const { status, size } = await sizeOf(url);
    if (size > 8 && url.endsWith(".snap")) return { size, tag: `${size}:${await readRange(url, size - 8, 8, { cache: "no-store" })}` };
    if (status !== 200 && status !== 206) return { size, tag: null };
    const h = (await nativeFetch(url, { method: "HEAD", cache: "no-cache" })).headers;
    return { size, tag: h.get("etag") ?? h.get("last-modified") ?? h.get("content-length") };
  } catch { return { size: 0, tag: null }; }            // offline: use what we have
}
// Use the copy in OPFS if it matches the published version; otherwise download it and store it in OPFS
async function fetchSnapshot(url, { status, log }) {
  const dir = await opfs(), have = dir && await kept(dir, url), { size, tag } = await versionOf(url);
  if (have && (tag === null || tag === have.meta.tag)) return have.file;
  const res = await nativeFetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  let got = 0;
  const body = res.body.pipeThrough(new TransformStream({ transform(b, c) {
    got += b.length;
    status(`Downloading snapshot: ${(got / MB).toFixed(0)}${size ? " / " + (size / MB).toFixed(0) : ""} MB`);
    c.enqueue(b);
  } }));
  const raw = url.endsWith(".snap") ? body.pipeThrough(new DecompressionStream("gzip")) : body;
  if (!dir) return new Response(raw).blob();
  log(`Downloading the snapshot ${have ? "(a newer version was published)" : "(first time only)"}`);
  return keep(dir, url, raw, { tag });
}

// On file:///, only module Workers from Blob URLs are blocked, so switch to classic Workers while booting
async function create(opts) {
  if (location.protocol !== "file:") return createKernel(opts);
  const Native = globalThis.Worker;
  globalThis.Worker = class extends Native { constructor(url, o) { super(url, { ...o, type: "classic" }); } };
  try { return await createKernel(opts); } finally { globalThis.Worker = Native; }
}

class Box {
  #tails = new Map();
  constructor(vm, stateKey) { this.vm = vm; this.stateKey = stateKey; this.resumed = null; }

  /** Run a command. Returns { stdout, stderr, exitCode } */
  exec(command, { input, cwd, env } = {}) {
    return this.vm.exec("sh", ["-c", command], { user: "root", input, env, ...(cwd && { cwd }) });
  }
  /** Like exec, but throws on failure and returns stdout on success */
  async sh(command, opts) {
    const r = await this.exec(command, opts);
    if (r.exitCode) throw new Error(r.stderr.trim() || `exit code ${r.exitCode}`);
    return r.stdout;
  }
  /** Write a file (string or Uint8Array) */
  put(path, data) { return this.sh(`mkdir -p "$(dirname "$P")" && cat > "$P"`, { input: data, env: { P: path } }); }
  /** Read a file */
  get(path) { return this.sh(`cat -- "$P"`, { env: { P: path } }); }
  /** Call an HTTP server running inside the guest */
  fetch(port, path, init) { return this.vm.fetch(`http://localhost:${port}${path}`, init); }

  /** Follow the output of a long-running command. Reattached automatically across snapshots */
  async tail(command, fn) {
    const p = await this.vm.spawn("sh", ["-c", `exec ${command}`], { pty: false, user: "root" });
    p.stderr.cancel();
    this.#tails.set(command, { p, fn });
    (async () => { try { for await (const t of p.stdout.pipeThrough(new TextDecoderStream())) fn(t); } catch {} })();
  }

  /** Capture the whole running Linux as a Blob. It pauses only briefly and keeps running */
  async snapshot({ gzip = true } = {}) {
    const tails = [...this.#tails];
    await Promise.all(tails.map(async ([, { p }]) => { await p.kill("TERM"); await p.ended; }));
    try {
      let snap;
      for (let left = 40; !snap; left--) {
        try { snap = await this.vm.snapshot({ dropCaches: true }); }
        catch (e) {                                   // wait while just-closed connections are still being cleaned up
          if (!left || !/in flight/.test(e.message)) throw e;
          await new Promise((r) => setTimeout(r, 50));
        }
      }
      const raw = new Blob([encodeSnapshot(snap)]);
      return gzip ? await new Response(raw.stream().pipeThrough(new CompressionStream("gzip"))).blob() : raw;
    } finally { for (const [command, { fn }] of tails) await this.tail(command, fn); }
  }

  /** Save the current state in the browser; the next boot() starts from it. Returns false where saving is not possible */
  async save() {
    const dir = this.stateKey && await opfs();
    if (!dir) return false;
    await keep(dir, this.stateKey, (await this.snapshot({ gzip: false })).stream(), { at: Date.now() });
    navigator.storage.persist?.();
    return true;
  }
  /** Whether save() can work here (needs https or localhost, and an image that is not a local file) */
  async savable() { return !!(this.stateKey && await opfs()); }
  /** Whether a saved state exists */
  async saved() { const dir = this.stateKey && await opfs(); return !!(dir && await kept(dir, this.stateKey)); }
  /** Delete the saved state */
  async reset() { const dir = await opfs(); if (dir) await forget(dir, this.stateKey); }
  stop() { this.vm.stop(); }
}

/**
 * Start Linux. Tries, in order: the saved state, the published .snap, a normal boot
 * @param {object} o
 * @param {string|Blob} [o.image]     URL or file of the .erofs. Omit for the minimal environment (busybox)
 * @param {string|Blob} [o.snapshot]  URL or file of the .snap
 * @param {number} [o.memory=512]     memory in MB, below 2000. A .snap always uses the value it was made with
 * @param {(box: Box) => any} [o.start]  called only after a normal boot; start your servers here
 * @param {string|null} [o.stateKey]  where save() stores the state. Defaults to the path of this page; null disables saving
 * @param {(text: string) => void} [o.status] progress
 * @param {(text: string) => void} [o.log]    log lines
 */
export async function boot({ image, snapshot, memory = 512, start, stateKey = "state:" + location.pathname, status = () => {}, log = () => {} } = {}) {
  const t0 = performance.now(), sec = () => ((performance.now() - t0) / 1000).toFixed(1);
  const support = await checkSupport();
  if (!support.ok) throw new Error("This browser is not supported: " + support.problems.join(" / "));
  status("Booting");
  if (typeof image === "string") image = new URL(image, location.href).href;
  if (typeof snapshot === "string" && snapshot) snapshot = new URL(snapshot, location.href).href;
  if (image instanceof Blob) stateKey = null;         // a local file may be a different one next time
  const opts = { worker: true, memoryMiB: memory, log: (m) => console.debug(m), ...await openImage(image) };
  const dir = stateKey && await opfs(), mine = dir && await kept(dir, stateKey);
  const tries = [
    mine && ["saved state", () => mine.file],
    snapshot && ["snapshot", () => typeof snapshot === "string" ? fetchSnapshot(snapshot, { status, log }) : snapshot],
  ];
  for (const [name, get] of tries.filter(Boolean)) {
    try {
      const file = await get();
      status(`Resuming from ${name}`);
      const box = new Box(await create({ ...opts, restore: await readSnapshot(file), ...(opts.worker && { transferRestore: true }) }), stateKey);
      box.resumed = name;
      log(`Resumed from ${name} in ${sec()} s`);
      return box;
    } catch (e) { log(`Could not use the ${name}: ${e.message}`); }
  }
  const box = new Box(await create(opts), stateKey);
  await box.exec("true");
  log(`Linux booted in ${sec()} s`);
  await start?.(box);
  return box;
}

/**
 * Send fetch() calls whose URL starts with the prefix to a server inside the guest.
 * Unless the prefix is "/", this also covers Request and URL objects
 */
export function routeFetch(prefix, handler) {
  const next = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    if (typeof input === "string") return input.startsWith(prefix) && !input.startsWith("//") ? handler(input, init) : next.call(globalThis, input, init);
    const url = new URL(input?.url ?? input, document.baseURI), here = new URL(document.baseURI);
    if (prefix === "/" || url.protocol !== here.protocol || url.host !== here.host || !url.pathname.startsWith(prefix)) return next.call(globalThis, input, init);
    return (async () => {
      if (!(input instanceof Request)) return handler(url.pathname + url.search, init);
      const r = new Request(input, init), body = /^(GET|HEAD)$/.test(r.method) ? undefined : await r.arrayBuffer();
      return handler(url.pathname + url.search, { method: r.method, headers: r.headers, body, redirect: r.redirect, credentials: r.credentials, signal: r.signal });
    })();
  };
}

/**
 * Talks to one server in the guest the way a browser does: keeps cookies and follows redirects.
 * (box.fetch() does neither, and the browser hides Set-Cookie from scripts, so cookies are read from the connection itself)
 */
export class Client {
  #box; #port; #jar = new Map();
  /** Called when a cookie has changed */
  onchange = () => {};
  constructor(box, port) { this.#box = box; this.#port = port; }
  /** The cookies as plain data, to keep them somewhere */
  get cookies() { return [...this.#jar.values()]; }
  set cookies(list) { this.#jar = new Map(list.map((c) => [c.name + ";" + c.path, c])); }

  #header(path) {
    const now = Date.now(), list = this.cookies.filter((c) => (c.expires === null || c.expires > now) && (path === c.path || path.startsWith(c.path.endsWith("/") ? c.path : c.path + "/")));
    return list.sort((a, b) => b.path.length - a.path.length).map((c) => `${c.name}=${c.value}`).join("; ");
  }
  #store(line, path) {
    const [pair, ...rest] = line.split(";"), eq = pair.indexOf("=");
    if (eq < 1) return;
    const c = { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim(), path: path.slice(0, path.lastIndexOf("/")) || "/", expires: null };
    let age = null;
    for (const a of rest) {
      const [k, v = ""] = a.split(/=(.*)/s).map((x) => x.trim());
      if (/^path$/i.test(k) && v.startsWith("/")) c.path = v;
      else if (/^max-age$/i.test(k) && /^-?\d+$/.test(v)) age = Date.now() + v * 1000;
      else if (/^expires$/i.test(k)) c.expires = Date.parse(v) || null;
    }
    c.expires = age ?? c.expires;
    const key = c.name + ";" + c.path, old = this.#jar.get(key);
    if (c.expires !== null && c.expires <= Date.now()) { if (this.#jar.delete(key)) this.onchange(); }
    else { this.#jar.set(key, c); if (old?.value !== c.value) this.onchange(); }
  }
  // A connection that adds Cookie to the request and picks up Set-Cookie from the response
  async #connect(port, options, path) {
    const { readable, writable } = await this.#box.vm.connect(port, options), writer = writable.getWriter();
    const cookie = this.#header(path);
    let first = !!cookie, head = "";
    return {
      writable: new WritableStream({
        write: async (chunk) => {
          if (first) {
            first = false;
            const at = chunk.indexOf(10) + 1, extra = new TextEncoder().encode(`Cookie: ${cookie}\r\n`);    // right after the request line
            const out = new Uint8Array(chunk.length + extra.length);
            out.set(chunk.subarray(0, at)); out.set(extra, at); out.set(chunk.subarray(at), at + extra.length);
            chunk = out;
          }
          await writer.write(chunk);
        },
        close: () => writer.close(), abort: (e) => writer.abort(e),
      }),
      readable: readable.pipeThrough(new TransformStream({
        transform: (chunk, out) => {
          if (head !== null) {
            for (const b of chunk) { head += String.fromCharCode(b); if (b === 10 && head.endsWith("\r\n\r\n")) break; }
            if (head.endsWith("\r\n\r\n") || head.length > 65536) {
              const bytes = Uint8Array.from(head, (c) => c.charCodeAt(0));
              for (const m of new TextDecoder().decode(bytes).matchAll(/^set-cookie:([^\r\n]*)/gim)) this.#store(m[1], path);
              head = null;
            }
          }
          out.enqueue(chunk);
        },
      })),
    };
  }

  async fetch(path, init = {}) {
    const origin = `http://localhost:${this.#port}`, finish = (r, url, redirected) => Object.defineProperties(r, { url: { value: url }, redirected: { value: redirected } });
    // What the page sees as the URL of the response
    const visible = (u) => (location.protocol.startsWith("http") ? location.origin : origin) + u.pathname + u.search;
    let url = new URL(path, origin);
    init = { ...init, headers: new Headers(init.headers) };
    for (let hops = 0; ; hops++) {
      const { pathname } = url;
      const r = await fetchOver(init.credentials === "omit" ? (p, o) => this.#box.vm.connect(p, o) : (p, o) => this.#connect(p, o, pathname), url.href, init);
      const to = [301, 302, 303, 307, 308].includes(r.status) && r.headers.get("location");
      if (!to || init.redirect === "manual") return finish(r, visible(url), hops > 0);
      if (init.redirect === "error" || hops >= 20) throw new TypeError(hops >= 20 ? "Too many redirects" : "Unexpected redirect");
      await r.body?.cancel();
      if (r.status === 303 ? !/^(GET|HEAD)$/i.test(init.method ?? "GET") : r.status < 303 && /^POST$/i.test(init.method ?? "GET")) {
        init.method = "GET"; delete init.body;
        for (const h of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) init.headers.delete(h);
      }
      const next = new URL(to, url);
      if (!/^(localhost|127\.0\.0\.1)$/.test(next.hostname) || (next.port && next.port !== String(this.#port))) return nativeFetch(next, init);    // leaves the guest
      url = new URL(next.pathname + next.search, origin);
    }
  }
}
export function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
