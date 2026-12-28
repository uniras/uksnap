// Build images/<name>/Dockerfile into an .erofs and a .snap with Node.js alone (no Docker)
//   node tools/build.mjs images/<name> [output/name]
import { createKernel, directBackend, nodeFs } from "unkernel";
import { openImage } from "@unoci/cli/src/image.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, label, toErofs } from "../dockerfile.js";
import { freeze, log, megabytes } from "./freeze.mjs";

const [dir, out = dir && path.join(path.dirname(path.resolve(dir)), path.basename(path.resolve(dir)))] = process.argv.slice(2);
if (!dir) { console.error("usage: node tools/build.mjs <directory with Dockerfile and setup.sh> [output/name]"); process.exit(2); }
const root = fileURLToPath(new URL("..", import.meta.url));
const CONTEXT = "/run/uksnap-context";              // the current directory, read-only: the source of COPY

try {
  const text = fs.readFileSync(path.join(dir, "Dockerfile"), "utf8");
  const vm = await build({
    text, context: CONTEXT,
    env: { PIP_ROOT_USER_ACTION: "ignore", PIP_DISABLE_PIP_VERSION_CHECK: "1", PIP_NO_CACHE_DIR: "1", PIP_PROGRESS_BAR: "off", npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    log: (t, kind) => kind === "step" ? log(t.trim()) : process.stdout.write(t),
    // Base images are kept in .cache, so that nothing is written outside this directory
    open: async (ref) => {
      const image = await openImage(ref, { cacheDir: process.env.UNOCI_CACHE_DIR ?? path.join(root, ".cache"), onLog: log });
      const vm = await createKernel({ memoryMiB: 2048, log: () => {}, distro: image.createDisk(), net: directBackend(), mounts: { [CONTEXT]: nodeFs(process.cwd(), { readOnly: true }) } });
      return { vm, workdir: image.meta.config?.workingDir };
    },
    download: async (url) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`Cannot fetch ${url} (HTTP ${r.status})`);
      return new Uint8Array(await r.arrayBuffer());
    },
  });
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  log("converting to erofs");
  const fd = fs.openSync(out + ".erofs", "w");
  await toErofs(vm, {
    wasm: fs.readFileSync(path.join(root, "node_modules/@unoci/cli/wasm/unoci.wasm")), id: "local-" + randomUUID(),
    write: (at, data) => { fs.writeSync(fd, data, 0, data.length, at); },
  });
  fs.closeSync(fd);
  vm.stop();
  log(megabytes(out + ".erofs"));
  await freeze(out, dir, Number(label(text, "memory") ?? 512));
  log("done");
  process.exit(0);
} catch (e) { console.error(`\n${e.message}`); process.exit(1); }
