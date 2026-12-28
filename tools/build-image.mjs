// Turn a Docker image (linux/arm64) into an .erofs, boot it, run setup.sh, and freeze it into a .snap when the script ends
//   node tools/build-image.mjs <image> <output/name> [directory with setup.sh and test.sh]
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { freeze, log, megabytes } from "./freeze.mjs";

const [image, out, dir] = process.argv.slice(2);
if (!image || !out) { console.error("usage: node tools/build-image.mjs <image> <output/name> [directory with setup.sh and test.sh]"); process.exit(2); }
const MB = 1048576, enc = new TextEncoder();

// --- Image settings ---
const [info] = JSON.parse(execFileSync("docker", ["image", "inspect", image], { encoding: "utf8" }));
if (info.Architecture !== "arm64") throw new Error(`An arm64 image is required (this one is ${info.Architecture}). Pass --platform linux/arm64 to docker build`);
const c = info.Config ?? {}, labels = c.Labels ?? {};
const memory = Number(labels["uksnap.memory"] ?? 512);

// --- docker export (tar) -> erofs. The converter (WASM) and the boot files below come from unoci (MIT) ---
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const profile = (c.Env ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)])
  .filter(([k]) => /^[A-Za-z_]\w*$/.test(k) && k !== "IFS").map(([k, v]) => `export ${k}=${quote(v)}\n`).join("");
const FILES = [
  ["etc/profile.d/unoci-env.sh", 0o644, profile],
  ["etc/inittab", 0o644, "::sysinit:/usr/lib/kw/rc\n::sysinit:/usr/lib/kw/net\nhvc0::respawn:/usr/bin/kwbox tty login\n::respawn:/usr/bin/kwbox tty serve\n::ctrlaltdel:/sbin/reboot\n::shutdown:/usr/lib/kw/shutdown\n"],
  ["usr/local/sbin/kw-init", 0o755, `#!/run/kw-lower/bin/busybox sh
[ -r /etc/profile.d/unoci-env.sh ] && . /etc/profile.d/unoci-env.sh
[ -d /run/kw-lower/kw/distro/run ] && /run/kw-lower/bin/busybox cp -a /run/kw-lower/kw/distro/run/. /run/ 2>/dev/null || true
exec /run/kw-lower/bin/busybox init
`],
  ["etc/hosts", 0o644, "127.0.0.1 localhost\n::1 localhost\n"],      // Docker fills this in only at run time
  ["usr/lib/kw-distro", 0o644, "uksnap\n"],
  ["usr/lib/kw-image", 0o644, info.Id + "\n"],
  ["etc/uksnap-workdir", 0o644, (c.WorkingDir || "/") + "\n"],
];
async function toErofs(file) {
  const PART = 4 * MB, fd = fs.openSync(file, "w");
  let x, failed;
  const wasm = fs.readFileSync(fileURLToPath(new URL("../node_modules/@unoci/cli/wasm/unoci.wasm", import.meta.url)));
  const { instance } = await WebAssembly.instantiate(wasm, { env: { host_write_part(no, ptr, len) {
    try { fs.writeSync(fd, new Uint8Array(x.memory.buffer, ptr >>> 0, len >>> 0), 0, len >>> 0, (no - 1) * PART); return 0; }
    catch (e) { failed = e; return -1; }
  } } });
  x = instance.exports;
  const check = (rc, what) => { if (failed) throw failed; if (rc) throw new Error(`erofs conversion failed (${what}: ${rc})`); };
  const give = (b, fn) => {
    const p = b.length ? x.wasm_alloc(b.length) >>> 0 : 0;
    if (p) new Uint8Array(x.memory.buffer, p, b.length).set(b);
    try { return fn(p, b.length); } finally { if (p) x.wasm_free(p, b.length); }
  };
  check(give(enc.encode("kwroot"), (p, n) => x.erofs_init(PART, 1, p, n, 0, 0)), "init");
  const id = execFileSync("docker", ["create", "--platform", "linux/arm64", image, "true"], { encoding: "utf8" }).trim();
  try {
    const tar = spawn("docker", ["export", id], { stdio: ["ignore", "pipe", "inherit"] });
    const done = new Promise((ok, ng) => { tar.on("error", ng); tar.on("close", ok); });
    for await (const b of tar.stdout) check(give(b, x.erofs_push), "push");
    const code = await done;
    if (code) throw new Error(`docker export failed (${code})`);
  } finally { execFileSync("docker", ["rm", id], { stdio: "ignore" }); }
  for (const d of ["proc", "sys", "dev", "run", "tmp"]) check(give(enc.encode(d), (p, n) => x.erofs_ensure_dir(p, n, d === "tmp" ? 0o1777 : 0o755)), d);
  for (const [name, mode, text] of FILES) check(give(enc.encode(name), (p, n) => give(enc.encode(text), (q, m) => x.erofs_add_file(p, n, mode, q, m))), name);
  check(x.erofs_finish(), "finish");
  fs.closeSync(fd);
}
fs.mkdirSync(path.dirname(out), { recursive: true });
const erofs = path.resolve(out + ".erofs");
log(`converting ${image} to erofs`);
await toErofs(erofs);
log(megabytes(erofs));

await freeze(out, dir, memory);
log("done");
process.exit(0);
