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
 * @param {boolean} [o.autosave=false] save the state automatically after changes. Visitors can switch it in the panel
 * @param {boolean} [o.panel=true] developer panel at the bottom of the page
 * @returns a Promise of { box, files, reload, save }. You can call fetch() without waiting for it
 */
export function fastapi({ image, snapshot, prefix = "/", memory = 512, autosave = false, panel = true } = {}) {
  let box, busy = false, settled = false, ready = Promise.withResolvers();
  ready.promise.catch(() => {});
  routeFetch(prefix, async (path, init) => {
    await ready.promise;
    if (/^(GET|HEAD)$/i.test(init?.method ?? "GET")) return box.fetch(8000, path, init);
    changes++;                                        // counted on both ends, in case a save happens in between
    try { return await box.fetch(8000, path, init); } finally { changes++; changed(); }
  });
  const files = new Map();
  const ui = panel ? makePanel() : { status: (t) => console.info("[uksnap]", t), log: (t) => console.info(t.trimEnd()), files() {}, running() {}, unsaved() {}, pick: null };
  const app = { box: null, files, reload, save };

  // --- Unsaved changes ---
  // Data: counts requests other than GET and HEAD. Code: compares the files with the version kept last (in the state or in the HTML)
  const EDITS = "/opt/uksnap/edits.json", snapshotOf = () => JSON.stringify([...files]);
  let changes = 0, savedChanges = 0, original, applied, keptCode, savable = false, saving = null, savedAt = null, leaving = false, failed = null, timer, since = 0;
  const unsaved = () => changes !== savedChanges || snapshotOf() !== keptCode;
  const worthSaving = () => changes !== savedChanges || applied !== keptCode;      // code is saved once it has been applied
  function changed() {
    ui.unsaved(!!box && unsaved(), saving, savedAt);
    clearTimeout(timer);
    if (!autosave || !savable || leaving || !worthSaving() || failed === changes + applied) { since = 0; return; }   // after a failure, wait for the next change
    since ||= performance.now();
    // Wait for a 3-second pause in the changes, but never longer than 30 seconds
    timer = setTimeout(autosaveNow, Math.max(0, Math.min(3000, since + 30000 - performance.now())));
  }
  async function autosaveNow() {
    if (busy || saving) return;                       // changed() runs again when they finish
    const at = changes + applied;
    try { await save(); } catch (e) { failed = at; clearTimeout(timer); ui.status(`Auto-save failed: ${e.message}`, true); }
  }
  async function save() {
    while (saving) await saving.catch(() => {});
    if (!savable || leaving) return false;
    clearTimeout(timer);
    return saving = (async () => {
      const count = changes, code = applied;
      ui.unsaved(true, true, savedAt);
      await box.put(EDITS, JSON.stringify({ original, applied: code }));
      if (!await box.save()) return false;
      savedChanges = count; keptCode = code; savedAt = new Date();
      return true;
    })().finally(() => { saving = null; since = 0; changed(); });
  }
  addEventListener("beforeunload", (e) => { if (box && !leaving && unsaved() && (panel || autosave)) { e.preventDefault(); e.returnValue = true; } });
  document.addEventListener("visibilitychange", () => { if (document.hidden && autosave && savable && worthSaving()) autosaveNow(); });

  async function loadFiles() {
    for (const s of document.querySelectorAll(SELECTOR)) {
      const src = s.getAttribute("src"), name = s.dataset.file ?? src;
      if (!src) { files.set(name, dedent(s.textContent)); continue; }
      const r = await nativeFetch(src).catch(() => null);
      if (r?.ok) files.set(name, await r.text());
      else { files.set(name, ""); ui.log(`Could not read ${src}. Drop the file onto this panel\n`, "err"); }
    }
    original = applied = keptCode = snapshotOf();
    ui.files();
  }
  // Bring back the code that was applied when the state was saved, unless the Python in the HTML has changed since then
  async function restoreEdits() {
    if (box.resumed !== "saved state") return;
    const saved = await box.get(EDITS).then(JSON.parse, () => null);
    if (!saved || saved.applied === original) return;
    if (saved.original !== original) return ui.log("The Python in the HTML has changed, so the edits in the saved state are not used\n", "info");
    files.clear();
    for (const [name, text] of JSON.parse(saved.applied)) files.set(name, text);
    applied = keptCode = saved.applied;
    ui.files();
    ui.log("Restored the edited Python from the saved state\n", "info");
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
    while (saving) await saving.catch(() => {});
    const t0 = performance.now();
    if (settled) { ready = Promise.withResolvers(); ready.promise.catch(() => {}); settled = false; }   // pending fetches keep waiting
    ui.status("Applying");
    try {
      const code = snapshotOf();
      for (const [name, text] of files) await box.put("/app/" + name, text);
      ui.log("--- applied ---\n", "info");
      if (await box.sh(`echo ${hex(32)} >/run/uksnap/ctl; cat /run/uksnap/reply`) !== "ready") throw new Error("The app did not start. See the log");
      ui.status(`Running (applied in ${((performance.now() - t0) / 1000).toFixed(2)} s)`);
      applied = code;
      settled = true; ready.resolve();
      document.dispatchEvent(new CustomEvent("uksnap:ready", { detail: app, bubbles: true }));
    } catch (e) { ui.status(e.message, true); settled = true; ready.reject(e); }
    finally { busy = false; ui.running(true); changed(); }
  }
  async function launch(img, snap) {
    box = app.box = await boot({ image: img, snapshot: snap, memory, start, status: ui.status, log: (t) => ui.log(t + "\n", "info") });
    savable = await box.savable();
    await box.tail("cat /run/uksnap/log", (t) => ui.log(t));
    await restoreEdits();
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
    let current;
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
    $("code").oninput = () => { files.set(current, $("code").value); changed(); };
    $("code").onkeydown = (e) => {
      if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.isComposing) { e.preventDefault(); $("code").setRangeText("    ", $("code").selectionStart, $("code").selectionEnd, "end"); $("code").oninput(); }
    };
    $("run").onclick = reload;
    addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !$("run").disabled) { e.preventDefault(); reload(); } });
    host.ondragover = (e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); };
    host.ondrop = async (e) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      for (const f of [...e.dataTransfer.files]) { files.set(f.name, await f.text()); show(f.name); }
      reload();
    };
    $("add").onclick = () => {
      const name = prompt("File name (e.g. lib.py)")?.trim();
      if (name) { if (!files.has(name)) files.set(name, ""); show(name); changed(); }
    };
    $("save").onclick = guard(async () => {
      status("Saving the state");
      if (!await save()) return status("Saving is not available here (open the page from https or localhost). Export still works", true);
      status(unsaved() ? "State saved, but it does not include code edits that have not been applied" : "State saved. Next time the page starts from here, data and code included");
    });
    $("reset").onclick = guard(async () => {
      if (!confirm("Delete the saved state, including data such as SQLite, and start over?")) return;
      leaving = true; clearTimeout(timer);
      while (saving) await saving.catch(() => {});
      await box.reset(); location.reload();
    });
    $("export").onclick = guard(async () => {
      status("Exporting");
      const count = changes, blob = await box.snapshot();
      if (!savable) savedChanges = count;             // the file is the only way to keep the data here
      changed();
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
      keptCode = snapshotOf(); changed();
    });
    // The visitor's choice is remembered for this page and overrides the autosave option
    const KEY = "uksnap:autosave:" + location.pathname;
    try { const v = localStorage.getItem(KEY); if (v !== null) autosave = v === "1"; } catch {}
    $("auto").checked = autosave;
    $("auto").onchange = () => { try { localStorage.setItem(KEY, $("auto").checked ? "1" : "0"); } catch {} autosave = $("auto").checked; failed = null; changed(); };
    open(false);
    return {
      status, log,
      files: () => show(files.keys().next().value),
      running: (on) => { for (const id of ["run", "save", "export"]) $(id).disabled = !on; },
      booted: async (b) => {
        $("reset").hidden = !await b.saved();
        if (!savable) { $("auto").disabled = true; $("auto").checked = false; $("autolabel").title = "Saving is not available here (open the page from https or localhost)"; }
      },
      unsaved: (on, busy, at) => {
        $("state").textContent = busy ? "Saving" : on ? "Unsaved changes" : at ? `Saved at ${at.toLocaleTimeString()}` : "";
        if (at) $("reset").hidden = false;
      },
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
#state { color: var(--sub); font-variant-numeric: tabular-nums; } #autolabel { display: flex; align-items: center; gap: 4px; white-space: nowrap; } #auto { margin: 0; accent-color: var(--accent); }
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
  <span id="state"></span>
  <label id="autolabel" title="Save the state automatically a few seconds after each change"><input id="auto" type="checkbox">Auto-save</label>
  <button id="save" disabled title="Save the running Linux and its data in the browser, and start from it next time">Save state</button>
  <button id="reset" hidden>Start over</button>
  <button id="export" disabled title="Download the current state as a .snap file">Export</button>
</div>
<div id="body" hidden><div id="edit"><div id="tabs"></div><textarea id="code" spellcheck="false"></textarea></div><pre id="log" tabindex="0" aria-label="Log"></pre></div>`;
