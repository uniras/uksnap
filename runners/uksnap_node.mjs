// Runs the app in /app and reloads it on request (started by uksnap_node.sh)
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import { createRequire, registerHooks, syncBuiltinESMExports, stripTypeScriptTypes } from "node:module";

const RUN = "/run/uksnap", PORT = 8000;
fs.mkdirSync("/app", { recursive: true });

// --- Randomness ---
// This process has been frozen, and every resumed copy would then produce the same numbers.
// The kernel is given new entropy on resume, so take everything from there instead of from Node's own generators
const urandom = fs.openSync("/dev/urandom", "r");
const fill = (view) => { fs.readSync(urandom, new Uint8Array(view.buffer, view.byteOffset, view.byteLength)); return view; };
const bytes = (n) => fill(Buffer.alloc(n));
const later = (value, callback) => { if (!callback) return value; process.nextTick(callback, null, value); };
crypto.randomBytes = (n, callback) => later(bytes(n), callback);
crypto.randomFillSync = (view, at = 0, n) => { const a = new Uint8Array(view.buffer ?? view, view.byteOffset ?? 0, view.byteLength); fill(a.subarray(at, n === undefined ? undefined : at + n)); return view; };
crypto.randomFill = (view, ...rest) => { const callback = rest.pop(); later(crypto.randomFillSync(view, ...rest), callback); };
crypto.randomInt = (a, b, callback) => {
  if (typeof b !== "number") [a, b, callback] = [0, a, b];
  const range = b - a, limit = 2 ** 48 - 2 ** 48 % range;
  let x; do x = bytes(6).readUIntBE(0, 6); while (x >= limit);
  return later(a + x % range, callback);
};
crypto.randomUUID = () => { const b = bytes(16); b[6] = b[6] & 15 | 64; b[8] = b[8] & 63 | 128; return b.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-"); };
crypto.webcrypto.getRandomValues = fill;
crypto.webcrypto.randomUUID = crypto.randomUUID;
Math.random = () => bytes(8).readUIntBE(0, 6) / 2 ** 48;
syncBuiltinESMExports();

// --- Load what the app is likely to need ---
const load = (name) => import(name).catch(() => null);
const [hono, adapter, express] = await Promise.all(["hono", "@hono/node-server", "express", "zod", "node:sqlite"].map(load));
try { stripTypeScriptTypes("const warm: number = 1"); } catch {}
{
  // Answer one request with each framework, to get first-call work out of the way
  const once = async (server) => {
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    await new Promise((ok) => http.request({ host: "127.0.0.1", port: server.address().port, method: "POST", headers: { "content-type": "application/json" } }, (r) => r.resume().on("end", ok)).end('{"a":1}'));
    server.closeAllConnections(); server.close();
  };
  if (express) await once(http.createServer(express.default().use(express.default.json()).post("/", (q, r) => r.json(q.body))));
  if (hono && adapter) await once(http.createServer(adapter.getRequestListener(new hono.Hono().post("/", async (c) => c.json(await c.req.json())).fetch)));
}

// --- Reloading ---
// Every version of the app gets its own copies of the modules in /app. Packages in node_modules are shared
let version = 0;
registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    return r.url?.startsWith("file:///app/") && !r.url.includes("/node_modules/") && context.conditions.includes("import") ? { ...r, url: r.url.split("?")[0] + "?v=" + version } : r;
  },
});
const { cache } = createRequire("/app/");

// Timers of the previous version must not keep running
const timers = new Set();
let own = false;
for (const [set, clear] of [["setInterval", "clearInterval"], ["setTimeout", "clearTimeout"]]) {
  const original = globalThis[set];
  globalThis[set] = Object.assign((...args) => {
    if (own) return original(...args);
    const t = original(...args);
    timers.add([clear, new WeakRef(t)]);
    return t;
  }, original);
}

// Whatever port the app asks for, it gets ours, so that examples with app.listen(3000) work as they are
let server = null, listening = null;
http.Server.prototype.listen = function (...args) {
  if (!listening || (server && server !== this)) return net.Server.prototype.listen.apply(this, args);
  server = this;
  const callback = args.findLast((a) => typeof a === "function");
  if (callback) this.once("listening", callback);
  this.once("listening", listening);
  return net.Server.prototype.listen.call(this, PORT, "127.0.0.1");
};
process.exit = (code) => { throw new Error(`The app called process.exit(${code ?? 0})`); };
process.on("uncaughtException", (e) => console.error(e));

async function reload() {
  for (const [clear, ref] of timers) { const t = ref.deref(); if (t) globalThis[clear](t); }
  timers.clear();
  if (server) { const old = server; server = null; old.closeAllConnections(); await new Promise((ok) => old.close(ok)); }
  for (const file of Object.keys(cache)) if (file.startsWith("/app/") && !file.includes("/node_modules/")) delete cache[file];
  version++;
  const main = ["ts", "mts", "js", "mjs", "cjs", "cts"].map((x) => `/app/main.${x}`).find((f) => fs.existsSync(f));
  if (!main) throw new Error("There is no main.ts or main.js");
  const up = new Promise((ok) => { listening = ok; });
  try {
    const module = await import(main), app = module.default ?? module.app;
    if (!server) {
      if (typeof app === "function") http.createServer(app).listen();                                    // Express, or a plain (req, res) function
      else if (typeof app?.fetch === "function") http.createServer((await import("@hono/node-server")).getRequestListener(app.fetch)).listen();    // Hono
    }
    own = true;
    const late = setTimeout(() => listening(new Error("Export the app (export default app), or call app.listen()")), 5000);
    own = false;
    const problem = await up;
    clearTimeout(late);
    if (problem) throw problem;
  } finally { listening = null; }
}

process.chdir("/app");
fs.writeFileSync(`${RUN}/ready`, "");
for await (const line of fs.createReadStream(`${RUN}/go`, { flags: "r+" })) {
  const result = await reload().then(() => "ready", (e) => { console.error(e); return "failed"; });
  fs.writeFileSync(`${RUN}/done`, result + "\n");
}
