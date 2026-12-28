// Runs a Dockerfile inside unkernel, without Docker (used by both build/ and tools/build.mjs)
//   Supported: FROM (single stage), RUN, COPY, ADD, ENV, WORKDIR
//   Ignored: EXPOSE, CMD, ENTRYPOINT, LABEL (start things in setup.sh instead)
const PROFILE = "/etc/profile.d/unoci-env.sh";     // ENV of the image, read at boot
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;

export function parse(text) {
  const lines = text.replaceAll("\r\n", "\n").split("\n"), steps = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (/^\s*(#|$)/.test(line)) continue;
    while (/\\\s*$/.test(line) && i + 1 < lines.length) {
      const next = lines[++i];
      line = line.replace(/\\\s*$/, "") + (/^\s*#/.test(next) ? "\\" : next);
    }
    const [, op, rest] = line.match(/^\s*(\w+)\s*([\s\S]*)$/) ?? [];
    const step = { op: op?.toUpperCase(), arg: rest?.trim() ?? "", text: line.trim() };
    const here = ["COPY", "RUN"].includes(step.op) && step.arg.match(/^<<(-?)(["']?)(\w+)\2\s*(.*)$/);
    if (here) {
      const body = [];
      while (++i < lines.length && (here[1] ? lines[i].replace(/^\t+/, "") : lines[i]) !== here[3]) body.push(here[1] ? lines[i].replace(/^\t+/, "") : lines[i]);
      if (i >= lines.length) throw new Error(`Unterminated heredoc (${here[3]})`);
      step.body = body.join("\n") + "\n"; step.arg = here[4];
    }
    steps.push(step);
  }
  if (steps[0]?.op !== "FROM") throw new Error("The first instruction must be FROM");
  return steps;
}

/**
 * Run every instruction and return the booted Linux with the result in it
 * @param {object} o
 * @param {string} o.text  the Dockerfile
 * @param {(ref: string) => Promise<{vm, workdir?: string}>} o.open  boot the base image
 * @param {(url: string) => Promise<Uint8Array>} o.download  fetch a file for ADD
 * @param {string} [o.context]  where the files for COPY are mounted in the guest
 * @param {object} [o.env]  extra environment for RUN, not kept in the image
 * @param {(text: string, kind: "step"|"out"|"err") => void} o.log
 * @param {(text: string) => void} [o.status]
 */
export async function build({ text, open, download, context, env = {}, log, status = () => {} }) {
  const steps = parse(text);
  let vm, workdir = "/";
  const absolute = (p) => p.startsWith("/") ? p : workdir.replace(/\/$/, "") + "/" + p.replace(/^\.\//, "");
  try {
    for (const [i, { op, arg, body, text: line }] of steps.entries()) {
      log(`\n[${i + 1}/${steps.length}] ${line}\n`, "step");
      status(`${i + 1}/${steps.length} ${op}`);
      const run = async (script, args = [], cwd = workdir) => {
        const p = await vm.spawn("sh", ["-c", `[ -r ${PROFILE} ] && . ${PROFILE}; ${script}`, "sh", ...args], { pty: false, user: "root", cwd, env });
        const pump = async (s, kind) => { for await (const t of s.pipeThrough(new TextDecoderStream())) log(t, kind); };
        const pumps = Promise.all([pump(p.stdout, "out"), pump(p.stderr, "err")]);
        await p.stdin.close();
        const end = await p.ended;
        await pumps;
        if (end.code !== 0) throw new Error(`${op} failed (${end.signal ? "signal " + end.signal : "exit code " + end.code})`);
      };
      const guest = async (script, args = [], input) => {
        const r = await vm.exec("sh", ["-c", script, "sh", ...args], { user: "root", ...(input != null && { input }) });
        if (r.exitCode) throw new Error(r.stderr || `${op} failed`);
        return r.stdout;
      };
      const write = (path, data) => guest('mkdir -p "$(dirname "$1")" && cat > "$1"', [path], data);
      // COPY and ADD: [flags] source... destination, or the same as a JSON array
      const files = () => {
        const flags = {};
        const rest = arg.replace(/^(--(\w+)(=(\S+))?\s+)+/, (all) => { for (const [, k, , v] of all.matchAll(/--(\w+)(=(\S+))?/g)) flags[k] = v ?? true; return ""; });
        if (flags.from) throw new Error("Multi-stage builds are not supported (--from)");
        const list = rest.startsWith("[") ? JSON.parse(rest) : rest.split(/\s+/);
        if (list.length < 2) throw new Error(`${op} needs a source and a destination`);
        return { flags, dest: absolute(list.at(-1)), sources: list.slice(0, -1) };
      };
      const finish = async (path, { chown, chmod }) => {
        if (chown) await guest('chown -R "$1" "$2"', [chown, path]);
        if (chmod) await guest('chmod -R "$1" "$2"', [chmod, path]);
      };

      if (op === "FROM") {
        if (vm) throw new Error("Multi-stage builds are not supported");
        const base = await open(arg.replace(/^--platform=\S+\s+/, "").split(/\s/)[0]);
        vm = base.vm; workdir = base.workdir || "/";
        await vm.exec("true", [], { user: "root" });
      } else if (op === "RUN") {
        if (/^\[/.test(arg)) await run('"$@"', JSON.parse(arg));
        else await run(body ?? arg);
      } else if (body && op === "COPY") {
        await write(absolute(arg), body);
      } else if (op === "COPY" || op === "ADD") {
        const { flags, dest, sources } = files();
        for (const source of sources) {
          if (op === "ADD" && /^https?:/.test(source)) {
            const path = dest.endsWith("/") ? dest + new URL(source).pathname.split("/").pop() : dest;
            await write(path, await download(source));
            await finish(path, flags);
            continue;
          }
          if (!context) throw new Error(op === "ADD" ? "ADD only supports the form: ADD https://... /path" : "COPY only supports heredocs (COPY <<EOF /path)");
          // Like Docker: the contents of a directory are copied, not the directory itself
          await guest(`set -e; cd "$1"; dest=$2; many=$4; IFS='
'
            case $dest in */) mkdir -p "$dest";; *) mkdir -p "$(dirname "$dest")"; [ "$many" = 1 ] || mkdir -p "$dest";; esac
            for s in $3; do
              [ -e "$s" ] || { echo "$s: not found in the build context" >&2; exit 1; }
              if [ -d "$s" ]; then mkdir -p "$dest"; cp -R "$s"/. "$dest"/; elif [ -d "$dest" ]; then cp "$s" "$dest"/; else cp "$s" "$dest"; fi
            done`, [context, dest, source.replace(/^\/+/, "") || ".", String(sources.length)]);
          await finish(dest, flags);
        }
      } else if (op === "WORKDIR") {
        workdir = absolute(arg.replace(/^"(.*)"$/, "$1"));
        await guest('mkdir -p "$1"', [workdir]);
      } else if (op === "ENV") {
        const pairs = arg.includes("=") ? [...arg.matchAll(/(\w+)=("(?:[^"\\]|\\.)*"|\S*)/g)].map(([, k, v]) => [k, v.replace(/^"|"$/g, "")]) : [arg.match(/^(\w+)\s+(.*)$/).slice(1)];
        let lines = "";
        for (let [k, v] of pairs) {
          for (const [all, a, b] of [...v.matchAll(/\$(?:\{(\w+)\}|(\w+))/g)]) v = v.replace(all, await guest(`[ -r ${PROFILE} ] && . ${PROFILE}; printenv "$1" | tr -d '\\n' || true`, [a ?? b]).then((x) => () => x));
          lines += `export ${k}=${quote(v)}\n`;
        }
        await guest(`mkdir -p /etc/profile.d && cat >> ${PROFILE}`, [], lines);
      } else if (["EXPOSE", "CMD", "ENTRYPOINT", "LABEL"].includes(op)) {
        if (op === "CMD" || op === "ENTRYPOINT") log(`${op} is ignored. Start things in setup.sh instead\n`, "out");
      } else throw new Error(`${op} is not supported`);
    }
    await vm.exec("sh", ["-c", "cat > /etc/uksnap-workdir"], { user: "root", input: workdir + "\n" });
    await vm.sync();
    return vm;
  } catch (e) { vm?.stop(); throw e; }
}

/** The value of LABEL uksnap.<name>, if there is one */
export function label(text, name) {
  for (const { op, arg } of parse(text)) if (op === "LABEL") { const m = arg.match(new RegExp(`(?:^|\\s)"?uksnap\\.${name}"?="?([^"\\s]+)`)); if (m) return m[1]; }
}

/**
 * Pack the files of a running Linux into a tar and turn it into an erofs with the unoci converter
 * @param {object} o
 * @param {BufferSource} o.wasm  unoci.wasm
 * @param {string} o.id  written to the image, to tell builds apart
 * @param {(offset: number, data: Uint8Array) => void} o.write
 * @param {(bytes: number) => void} [o.progress]
 */
export async function toErofs(vm, { wasm, id, write, progress = () => {} }) {
  const PART = 4 << 20, enc = new TextEncoder();
  let x, failed;
  const { instance } = await WebAssembly.instantiate(wasm, { env: {
    host_write_part(no, ptr, len) {
      try { write((no - 1) * PART, new Uint8Array(x.memory.buffer, ptr >>> 0, len >>> 0)); return 0; } catch (e) { failed = e; return -1; }
    },
  } });
  x = instance.exports;
  const check = (rc) => { if (failed) throw failed; if (rc) throw new Error(`erofs conversion error (${rc})`); };
  const give = (b, fn) => {
    const p = b.length ? x.wasm_alloc(b.length) >>> 0 : 0;
    if (p) new Uint8Array(x.memory.buffer, p, b.length).set(b);
    try { return fn(p, b.length); } finally { if (p) x.wasm_free(p, b.length); }
  };
  check(give(enc.encode("kwroot"), (p, n) => x.erofs_init(PART, 1, p, n, 0, 0)));
  // Leave out virtual file systems and what unkernel overlays at boot. The "./" keeps deeper directories of the same name, such as src/sys
  const skip = ["proc", "sys", "dev", "run", "tmp", "usr/lib/kw", "usr/bin/kwbox", "usr/lib/kw-image"];
  const p = await vm.spawn("tar", ["-c", "-C", "/", ...skip.flatMap((s) => ["--exclude", "./" + s]), "."], { pty: false, user: "root" });
  p.stdin.close();
  let err = "", got = 0;
  const errs = (async () => { for await (const t of p.stderr.pipeThrough(new TextDecoderStream())) err += t; })();
  for await (const b of p.stdout) { got += b.length; check(give(b, x.erofs_push)); progress(got); }
  await errs;
  if ((await p.ended).code) throw new Error("tar failed: " + err);
  for (const d of ["proc", "sys", "dev", "run", "tmp"]) check(give(enc.encode(d), (p, n) => x.erofs_ensure_dir(p, n, d === "tmp" ? 0o1777 : 0o755)));
  check(give(enc.encode("usr/lib/kw-image"), (p, n) => give(enc.encode(id + "\n"), (q, m) => x.erofs_add_file(p, n, 0o644, q, m))));
  check(x.erofs_finish());
}
