// Boot an .erofs, run setup.sh, freeze the machine into a .snap, and verify it
import { createKernel, encodeSnapshot, decodeSnapshot } from "unkernel";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import path from "node:path";
import { runSetup } from "../setup.js";

const MB = 1048576;
const t0 = performance.now();
export const log = (t) => console.log(`[${((performance.now() - t0) / 1000).toFixed(1)}s] ${t}`);
export const megabytes = (file) => `${path.basename(file)} ${(fs.statSync(file).size / MB).toFixed(1)} MB`;

// A .snap only works with the same version of unkernel, so check that uksnap.js uses it too
const root = new URL("../", import.meta.url), ver = JSON.parse(fs.readFileSync(new URL("node_modules/unkernel/package.json", root))).version;
if (!fs.readFileSync(new URL("uksnap.js", root), "utf8").includes(`/unkernel@${ver}/`)) throw new Error(`package.json (${ver}) and uksnap.js use different versions of unkernel`);

// Must match imageId in uksnap.js (first and last 1 MB, plus the size)
function imageId(file) {
  const fd = fs.openSync(file, "r"), size = fs.fstatSync(fd).size, n = Math.min(MB, size);
  const all = Buffer.alloc(n * 2 + 8);
  fs.readSync(fd, all, 0, n, 0); fs.readSync(fd, all, n, n, size - n);
  all.writeDoubleBE(size, n * 2);
  fs.closeSync(fd);
  return createHash("sha256").update(all).digest("hex");
}

/**
 * Makes <out>.snap and <out>.packages.md from <out>.erofs
 * @param {string} out  path without the extension
 * @param {string} [dir]  directory with setup.sh and test.sh
 * @param {number} [memory]  in MB
 */
export async function freeze(out, dir, memory = 512) {
  if (!(memory >= 128 && memory < 2000)) throw new Error("uksnap.memory must be at least 128 and below 2000 (browsers cannot resume anything larger)");
  const read = (name) => { const f = dir && path.join(dir, name); return f && fs.existsSync(f) ? fs.readFileSync(f, "utf8").replaceAll("\r\n", "\n") : null; };
  const setup = read("setup.sh"), test = read("test.sh");
  if (setup === null) console.log("No setup.sh: freezing right after boot (CMD is not run)");
  const erofs = path.resolve(out + ".erofs"), snapFile = out + ".snap";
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
  log(megabytes(snapFile));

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
    const npm = (await sh(vm, `[ -d /node_modules ] && command -v node >/dev/null && node -e '
      const fs = require("fs"), rows = [];
      const walk = (dir) => { for (const n of fs.existsSync(dir) ? fs.readdirSync(dir) : []) { if (n[0] === "@") walk(dir + "/" + n); else if (n[0] !== ".") { try { const p = JSON.parse(fs.readFileSync(dir + "/" + n + "/package.json")); rows.push("| " + p.name + " | " + p.version + " | " + (p.license?.type ?? p.license ?? "unknown") + " |"); } catch {} walk(dir + "/" + n + "/node_modules"); } } };
      walk("/node_modules");
      console.log("## Node.js packages\\n\\nNode.js itself: " + process.version + "\\n\\n| Name | Version | License |\\n| --- | --- | --- |\\n" + rows.sort().join("\\n"));'`)).stdout;
    const php = (await sh(vm, "command -v php >/dev/null && php -r 'echo \"## PHP\\n\\nPHP itself: \", PHP_VERSION, \" (PHP License 3.01)\\n\";'")).stdout;
    fs.writeFileSync(out + ".packages.md", `# Contents of ${path.basename(out)}\n\n${[list, npm, php].filter(Boolean).join("\n")}`);
    vm.stop();
  }
}
