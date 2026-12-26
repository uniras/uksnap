// Turn a Docker image (linux/arm64) into an .erofs, boot it, run setup.sh, and freeze it into a .snap when the script ends
//   node tools/build-image.mjs <image> <output/name> [directory with setup.sh and test.sh]
import { createKernel, encodeSnapshot, decodeSnapshot } from "unkernel";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSetup } from "../setup.js";

const [image, out, dir] = process.argv.slice(2);
if (!image || !out) { console.error("usage: node tools/build-image.mjs <image> <output/name> [directory with setup.sh and test.sh]"); process.exit(2); }
// A .snap only works with the same version of unkernel, so check that uksnap.js uses it too
const root = new URL("../", import.meta.url), ver = JSON.parse(fs.readFileSync(new URL("node_modules/unkernel/package.json", root))).version;
if (!fs.readFileSync(new URL("uksnap.js", root), "utf8").includes(`/unkernel@${ver}/`)) throw new Error(`package.json (${ver}) and uksnap.js use different versions of unkernel`);
const MB = 1048576, enc = new TextEncoder();
const t0 = performance.now(), log = (t) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1)}s] ${t}`);

// --- Image settings ---
const [info] = JSON.parse(execFileSync("docker", ["image", "inspect", image], { encoding: "utf8" }));
if (info.Architecture !== "arm64") throw new Error(`An arm64 image is required (this one is ${info.Architecture}). Pass --platform linux/arm64 to docker build`);
const c = info.Config ?? {}, labels = c.Labels ?? {};
const memory = Number(labels["uksnap.memory"] ?? 512);
const read = (name) => { const f = dir && path.join(dir, name); return f && fs.existsSync(f) ? fs.readFileSync(f, "utf8").replaceAll("\r\n", "\n") : null; };
const setup = read("setup.sh"), test = read("test.sh");
if (setup === null) console.log("No setup.sh: freezing right after boot (CMD is not run)");
if (!(memory >= 128 && memory < 2000)) throw new Error("uksnap.memory must be at least 128 and below 2000 (browsers cannot resume anything larger)");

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
// Must match imageId in uksnap.js (first and last 1 MB, plus the size)
function imageId(file) {
  const fd = fs.openSync(file, "r"), size = fs.fstatSync(fd).size, n = Math.min(MB, size);
  const all = Buffer.alloc(n * 2 + 8);
  fs.readSync(fd, all, 0, n, 0); fs.readSync(fd, all, n, n, size - n);
  all.writeDoubleBE(size, n * 2);
  fs.closeSync(fd);
  return createHash("sha256").update(all).digest("hex");
}

fs.mkdirSync(path.dirname(out), { recursive: true });
const erofs = path.resolve(out + ".erofs"), snapFile = out + ".snap";
log(`converting ${image} to erofs`);
await toErofs(erofs);
log(`${path.basename(erofs)} ${(fs.statSync(erofs).size / MB).toFixed(1)} MB`);

const base = { distro: { kind: "file", path: erofs, sha256: imageId(erofs) }, memoryMiB: memory, log: () => {} };
const sh = (vm, script, args = []) => vm.exec("sh", ["-c", script, "sh", ...args], { user: "root" });

// --- Boot, run setup.sh, and freeze when it ends ---
let snap;
{
  const vm = await createKernel(base);
  await sh(vm, "true");
  log("booted");
  if (setup !== null) { await runSetup(vm, setup, { log: console.log }); log("setup.sh finished"); }
  for (let left = 100; !snap; left--) {
    try { snap = await vm.snapshot({ dropCaches: true }); }
    catch (e) { if (!left || !/in flight/.test(e.message)) throw e; await new Promise((r) => setTimeout(r, 50)); }
  }
  vm.stop();
}
fs.writeFileSync(snapFile, gzipSync(encodeSnapshot(snap), { level: 9 }));
log(`${path.basename(snapFile)} ${(fs.statSync(snapFile).size / MB).toFixed(1)} MB`);

// --- Resume from the written file to verify it ---
{
  const t1 = performance.now();
  const vm = await createKernel({ ...base, restore: decodeSnapshot(gunzipSync(fs.readFileSync(snapFile))) });
  log(`resumed in ${((performance.now() - t1) / 1000).toFixed(1)} s`);
  if (test !== null) {
    const r = await sh(vm, test);
    if (r.exitCode) { console.error(r.stdout + r.stderr); throw new Error(`test.sh failed (exit code ${r.exitCode})`); }
    log("test.sh passed");
  }
  // List the software inside, for license notices
  const list = (await sh(vm, `[ -r /etc/profile.d/unoci-env.sh ] && . /etc/profile.d/unoci-env.sh
    if command -v apk >/dev/null; then echo '## Alpine Linux packages'; echo; echo '| Package | Source package | License |'; echo '| --- | --- | --- |'
      apk list -I 2>/dev/null | grep -v '^\\.' | sed -E 's/^([^ ]+) [^ ]+ \\{([^}]*)\\} \\((.*)\\) \\[.*$/| \\1 | \\2 | \\3 |/' | sort; echo
    elif command -v dpkg-query >/dev/null; then echo '## Debian packages'; echo; echo 'The license of each package is in /usr/share/doc/<package>/copyright inside the image.'; echo; echo '| Package | Version |'; echo '| --- | --- |'
      dpkg-query -W -f '| \${Package} | \${Version} |\\n'; echo; fi
    if command -v python3 >/dev/null; then python3 - <<'PY'
import importlib.metadata as m, sys
print("## Python packages\\n\\nPython itself:", sys.version.split()[0], "\\n\\n| Name | Version | License |\\n| --- | --- | --- |")
for d in sorted(m.distributions(), key=lambda d: d.metadata["Name"].lower()):
    M = d.metadata
    l = M.get("License-Expression") or next((c.split(" :: ")[-1] for c in M.get_all("Classifier") or [] if c.startswith("License")), None) or (M.get("License") or "unknown").split("\\n")[0]
    print("|", M["Name"], "|", d.version, "|", l, "|")
PY
    fi`)).stdout;
  fs.writeFileSync(out + ".packages.md", `# Contents of ${path.basename(out)}\n\n${list}`);
  vm.stop();
}
log("done");
process.exit(0);
