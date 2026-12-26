// uksnap: start unkernel (Linux in WASM) from an already-booted state
// MIT License
import { createKernel, checkSupport, BaseDisk, DistroDisk, encodeSnapshot, decodeSnapshot } from "https://cdn.jsdelivr.net/npm/unkernel@0.3.0-261211-8c60aa6/dist/web.mjs";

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
  let size = 0;
  const range = async (o, n) => {
    const r = await nativeFetch(source, { headers: { range: `bytes=${o}-${o + n - 1}` } });
    if (r.status !== 206) { r.body?.cancel(); throw new Error(r.ok ? "The server hosting the image does not support Range requests" : `Cannot read the image (HTTP ${r.status})`); }
    size = Number(r.headers.get("content-range").split("/")[1]);
    return new Uint8Array(await r.arrayBuffer());
  };
  await range(0, 1);
  return { distro: { kind: "http", url: source, ignoreValidator: true, sha256: await imageId(size, range) } };
}

// --- Snapshots ---
async function readSnapshot(blob) {
  const [a, b] = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (a === 0x1f && b === 0x8b) blob = await new Response(blob.stream().pipeThrough(new DecompressionStream("gzip"))).blob();
  return decodeSnapshot(new Uint8Array(await blob.arrayBuffer()));
}
// Use the copy in OPFS if it matches the published version; otherwise download it and store it in OPFS
async function fetchSnapshot(url, { status, log }) {
  const dir = await opfs(), have = dir && await kept(dir, url);
  const tag = await nativeFetch(url, { method: "HEAD", cache: "no-cache" })
    .then((r) => r.ok ? [r.headers.get("etag") ?? r.headers.get("last-modified"), r.headers.get("content-length")].join() : null, () => null);
  if (have && (tag === null || tag === have.meta.tag)) return have.file;
  const res = await nativeFetch(url, { cache: "no-cache" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get("content-length"));
  let got = 0;
  const body = res.body.pipeThrough(new TransformStream({ transform(b, c) {
    got += b.length;
    status(`Downloading snapshot: ${(got / MB).toFixed(0)}${total ? " / " + (total / MB).toFixed(0) : ""} MB`);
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

/** Send fetch() calls whose URL starts with the prefix to a server inside the guest */
export function routeFetch(prefix, handler) {
  const next = globalThis.fetch;
  globalThis.fetch = (input, init) =>
    typeof input === "string" && input.startsWith(prefix) && !input.startsWith("//") ? handler(input, init) : next.call(globalThis, input, init);
}
export function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
