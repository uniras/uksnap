// uksnap/fastapi: run Python written in HTML on a real FastAPI inside the browser
// MIT License
import { boot, routeFetch, nativeFetch, download } from "./uksnap.js";

const pristine = document.documentElement.cloneNode(true);    // untouched copy of the page, for "Save HTML"
const SELECTOR = 'script[type="text/x-python"]';
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => x.toString(16).padStart(2, "0")).join("");
function dedent(text) {
  const lines = text.replaceAll("\r\n", "\n").replace(/^[ \t]*\n/, "").replace(/\s+$/, "\n").split("\n");
  const n = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^[ \t]*/)[0].length));
  return Number.isFinite(n) && n ? lines.map((l) => l.slice(n)).join("\n") : lines.join("\n");
}

/**
 * @param {object} o
 * @param {string} o.image      .erofs with FastAPI installed
 * @param {string} [o.snapshot] .snap with FastAPI already loaded (makes startup fast)
 * @param {string} [o.prefix="/"] send fetch() calls whose URL starts with this to FastAPI
 * @param {boolean} [o.panel=true] developer panel at the bottom of the page
 * @returns a Promise of { box, files, reload }. You can call fetch() without waiting for it
 */
export function fastapi({ image, snapshot, prefix = "/", memory = 512, panel = true } = {}) {
  let box, busy = false, settled = false, ready = Promise.withResolvers();
  ready.promise.catch(() => {});
  routeFetch(prefix, async (path, init) => { await ready.promise; return box.fetch(8000, path, init); });
  const files = new Map();
  const ui = panel ? makePanel() : { status: (t) => console.info("[uksnap]", t), log: (t) => console.info(t.trimEnd()), files() {}, running() {}, pick: null };
  const app = { box: null, files, reload };

  async function loadFiles() {
    for (const s of document.querySelectorAll(SELECTOR)) {
      const src = s.getAttribute("src"), name = s.dataset.file ?? src;
      if (!src) { files.set(name, dedent(s.textContent)); continue; }
      const r = await nativeFetch(src).catch(() => null);
      if (r?.ok) files.set(name, await r.text());
      else { files.set(name, ""); ui.log(`Could not read ${src}. Drop the file onto this panel\n`, "err"); }
    }
    ui.files();
  }
  async function start(b) {
    ui.status("Loading FastAPI (slow, because there is no .snap)");
    const t0 = performance.now();
    if ((await b.exec("[ -f /opt/uksnap/uksnap_fastapi.py ]")).exitCode)
      await b.put("/opt/uksnap/uksnap_fastapi.py", await (await nativeFetch(new URL("runners/uksnap_fastapi.py", import.meta.url))).text());
    await b.sh(`[ -r /etc/profile.d/unoci-env.sh ] && . /etc/profile.d/unoci-env.sh
      setsid python3 /opt/uksnap/uksnap_fastapi.py </dev/null >/tmp/uksnap-start.log 2>&1 &
      echo $! >/tmp/uksnap-pid`);
    const r = await b.exec("while [ ! -e /run/uksnap/ready ]; do kill -0 $(cat /tmp/uksnap-pid) 2>/dev/null || exit 1; sleep 0.2; done");
    if (r.exitCode) throw new Error("Could not start FastAPI. Check that fastapi and uvicorn are installed in the image\n" + await b.exec("cat /tmp/uksnap-start.log").then((x) => x.stdout));
    ui.log(`FastAPI loaded in ${((performance.now() - t0) / 1000).toFixed(1)} s\n`, "info");
  }
  async function reload() {
    if (busy || !box) return;
    busy = true; ui.running(false);
    const t0 = performance.now();
    if (settled) { ready = Promise.withResolvers(); ready.promise.catch(() => {}); settled = false; }   // pending fetches keep waiting
    ui.status("Applying");
    try {
      for (const [name, text] of files) await box.put("/app/" + name, text);
      ui.log("--- applied ---\n", "info");
      if (await box.sh(`echo ${hex(32)} >/run/uksnap/ctl; cat /run/uksnap/reply`) !== "ready") throw new Error("The app did not start. See the log");
      ui.status(`Running (applied in ${((performance.now() - t0) / 1000).toFixed(2)} s)`);
      settled = true; ready.resolve();
      dispatchEvent(new CustomEvent("uksnap:ready", { detail: app }));
    } catch (e) { ui.status(e.message, true); settled = true; ready.reject(e); }
    finally { busy = false; ui.running(true); }
  }
  async function launch(img, snap) {
    box = app.box = await boot({ image: img, snapshot: snap, memory, start, status: ui.status, log: (t) => ui.log(t + "\n", "info") });
    await box.tail("cat /run/uksnap/log", (t) => ui.log(t));
    await ui.booted?.(box);
    await reload();
    return app;
  }
  const running = (async () => {
    await loadFiles();
    // On file:///, relative paths cannot be read. If the URL is unreadable, ask the user to pick the files
    const readable = (u) => location.protocol !== "file:" || /^https?:/i.test(u);
    let why = "";
    if (image && readable(image)) {
      const ok = await nativeFetch(image, { method: "HEAD", cache: "no-cache" }).then((r) => r.ok || `HTTP ${r.status}`, () => "connection failed");
      if (ok === true) return launch(image, snapshot && readable(snapshot) ? snapshot : undefined);
      why = `Cannot read ${image} (${ok}). `;
    }
    if (!ui.pick) throw new Error(why || "Cannot read the image");
    const [img, snap] = await ui.pick(why);
    return launch(img, snap);
  })();
  running.catch((e) => { ui.status(e.message, true); console.error(e); ready.reject(e); });
  return running;

  // --- Developer panel ---
  function makePanel() {
    const host = document.createElement("uksnap-panel"), root = host.attachShadow({ mode: "open" });
    root.innerHTML = PANEL;
    document.body.append(host);
    const $ = (id) => root.getElementById(id);
    let current, dirty = false;
    const open = (on) => { $("body").hidden = !on; $("toggle").setAttribute("aria-expanded", on); document.body.style.paddingBottom = host.getBoundingClientRect().height + "px"; };
    const show = (name) => { current = name; $("code").value = files.get(name) ?? ""; $("code").setAttribute("aria-label", name); tabs(); };
    const tabs = () => $("tabs").replaceChildren(...[...files.keys()].map((name) => {
      const b = document.createElement("button");
      b.textContent = name; b.setAttribute("aria-current", name === current); b.onclick = () => show(name);
      return b;
    }));
    const status = (t, bad = false) => { $("status").textContent = t; $("status").classList.toggle("bad", bad); if (bad) open(true); };
    const log = (text, cls = "") => {
      const el = $("log"), s = document.createElement("span");
      s.className = cls; s.textContent = text; el.append(s);
      while (el.childNodes.length > 800) el.firstChild.remove();
      el.scrollTop = el.scrollHeight;
    };
    const guard = (fn) => async () => { try { await fn(); } catch (e) { status(e.message, true); } };
    $("toggle").onclick = () => open($("body").hidden);
    $("code").oninput = () => { files.set(current, $("code").value); dirty = true; };
    $("code").onkeydown = (e) => {
      if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.isComposing) { e.preventDefault(); $("code").setRangeText("    ", $("code").selectionStart, $("code").selectionEnd, "end"); $("code").oninput(); }
    };
    $("run").onclick = reload;
    addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !$("run").disabled) { e.preventDefault(); reload(); } });
    addEventListener("beforeunload", (e) => { if (dirty) e.preventDefault(); });
    host.ondragover = (e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); };
    host.ondrop = async (e) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      for (const f of [...e.dataTransfer.files]) { files.set(f.name, await f.text()); dirty = true; show(f.name); }
      reload();
    };
    $("add").onclick = () => {
      const name = prompt("File name (e.g. lib.py)")?.trim();
      if (name) { if (!files.has(name)) { files.set(name, ""); dirty = true; } show(name); }
    };
    $("save").onclick = guard(async () => {
      status("Saving the state");
      if (!await box.save()) return status("Saving is not available here (open the page from https or localhost). Export still works", true);
      $("reset").hidden = false;
      status("State saved. Next time the page starts from here, data included");
    });
    $("reset").onclick = guard(async () => {
      if (!confirm("Delete the saved state, including data such as SQLite, and start over?")) return;
      await box.reset(); location.reload();
    });
    $("export").onclick = guard(async () => {
      status("Exporting");
      const blob = await box.snapshot();
      download(blob, "fastapi.snap");
      status(`Exported a .snap (${(blob.size / 1048576).toFixed(0)} MB). It includes any data entered so far`);
    });
    $("html").onclick = guard(async () => {
      for (const [name, text] of files) if (/<(?:\/script|!--)/i.test(text)) throw new Error(`${name} contains a closing script tag or an HTML comment, so it cannot be embedded in HTML`);
      const doc = pristine.cloneNode(true), old = [...doc.querySelectorAll(SELECTOR)];
      const made = [...files].flatMap(([name, text]) => {
        const s = document.createElement("script");
        s.type = "text/x-python"; s.dataset.file = name; s.textContent = "\n" + text;
        return [s, "\n"];
      });
      if (old[0]) old[0].before(...made); else doc.querySelector("body").append(...made);
      old.forEach((s) => s.remove());
      download(new Blob(["<!DOCTYPE html>\n" + doc.outerHTML + "\n"], { type: "text/html" }), decodeURIComponent(location.pathname.split("/").pop()) || "index.html");
      dirty = false;
    });
    open(false);
    return {
      status, log,
      files: () => show(files.keys().next().value),
      running: (on) => { for (const id of ["run", "save", "export"]) $(id).disabled = !on; },
      booted: async (b) => { $("reset").hidden = !await b.saved(); },
      pick: (why) => new Promise((resolve) => {
        status(why + "Choose the .erofs and .snap files (.snap is optional)", !!why);
        $("pick").hidden = false;
        $("pick").onclick = () => {
          const i = document.createElement("input");
          i.type = "file"; i.multiple = true;
          i.onchange = () => {
            const find = (ext) => [...i.files].find((f) => f.name.toLowerCase().endsWith(ext));
            if (!find(".erofs")) return status("No .erofs selected. Hold Ctrl (or Cmd) and click to choose both files", true);
            $("pick").hidden = true;
            resolve([find(".erofs"), find(".snap")]);
          };
          i.click();
        };
      }),
    };
  }
}

const PANEL = `<style>
:host { all: initial; position: fixed; inset: auto 0 0 0; z-index: 2147483000; color-scheme: light dark;
  --bg: light-dark(#eef2f1, #171c1d); --ink: light-dark(#1c2829, #dfe6e4); --sub: light-dark(#566566, #93a2a1);
  --line: light-dark(#c8d1cf, #333d3e); --sel: light-dark(#d9e2e0, #2a3334); --accent: light-dark(#a83f14, #f0936a); --on: light-dark(#fff, #24120a); --err: light-dark(#a3202c, #ff9a9a);
  --mono: "Cascadia Mono", Consolas, Menlo, "BIZ UDGothic", "MS Gothic", monospace;
  font: 13px/1.5 "Segoe UI", "Hiragino Sans", "Yu Gothic UI", Meiryo, system-ui, sans-serif; color: var(--ink); background: var(--bg); border-top: 1px solid var(--line); }
* { box-sizing: border-box; } [hidden] { display: none !important; }
button { font: inherit; color: inherit; background: none; border: 1px solid var(--line); border-radius: 5px; padding: 2px 10px; cursor: pointer; white-space: nowrap; }
button:hover:not(:disabled) { background: var(--sel); } button:disabled { opacity: .5; cursor: default; }
button.main, button.main:hover:not(:disabled) { background: var(--accent); border-color: var(--accent); color: var(--on); }
:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
#bar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; padding: 6px 10px; }
#status { flex: 1 1 160px; color: var(--sub); font-variant-numeric: tabular-nums; } #status.bad { color: var(--err); white-space: pre-wrap; }
#body { display: grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); height: 46vh; border-top: 1px solid var(--line); }
#edit { display: grid; grid-template-rows: auto minmax(0, 1fr); border-right: 1px solid var(--line); min-width: 0; }
#tabs { display: flex; flex-wrap: wrap; gap: 2px; padding: 4px; } #tabs button { border-color: transparent; font-family: var(--mono); } #tabs button[aria-current=true] { background: var(--sel); }
#code { width: 100%; border: 0; border-top: 1px solid var(--line); resize: none; padding: 8px 12px; background: none; color: inherit; font: 13px/1.6 var(--mono); white-space: pre; overflow: auto; }
#log { margin: 0; padding: 8px 12px; overflow: auto; font: 12px/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; } .info { color: var(--sub); } .err { color: var(--err); }
@media (max-width: 700px) { #body { grid-template-columns: minmax(0, 1fr); grid-template-rows: 3fr 2fr; height: 60vh; } #edit { border-right: 0; border-bottom: 1px solid var(--line); min-height: 0; } }
</style>
<div id="bar">
  <button id="toggle" aria-expanded="false" aria-controls="body">Code &amp; log</button>
  <span id="status" role="status">Preparing</span>
  <button id="pick" class="main" hidden>Choose files</button>
  <button id="run" class="main" disabled title="Ctrl+Enter">Apply</button>
  <button id="add">Add file</button>
  <button id="html" title="Download this page with your edited Python in it">Save HTML</button>
  <button id="save" disabled title="Save the running Linux and its data in the browser, and start from it next time">Save state</button>
  <button id="reset" hidden>Start over</button>
  <button id="export" disabled title="Download the current state as a .snap file">Export</button>
</div>
<div id="body" hidden><div id="edit"><div id="tabs"></div><textarea id="code" spellcheck="false"></textarea></div><pre id="log" tabindex="0" aria-label="Log"></pre></div>`;
