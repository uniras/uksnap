// uksnap/serve: run a backend written in HTML (Python, Node.js or PHP) inside the browser
// MIT License
import { boot, Client, routeFetch, nativeFetch, download } from "./uksnap.js";

// How each language is started. The programs in runners/ all speak the same small protocol (see docs/runtimes.md)
const RUNTIMES = {
  python: { name: "Python", image: "python", entry: "main.py", runner: "uksnap_python.py", command: "python3" },
  node: { name: "Node.js", image: "node", entry: "main.ts", runner: "uksnap_node.sh", command: "sh", extra: ["uksnap_node.mjs"] },
  php: { name: "PHP", image: "php", entry: "index.php", runner: "uksnap_php.sh", command: "sh", extra: ["uksnap_php_check.php", "uksnap_php_router.php"] },
};
const here = (path) => new URL(path, import.meta.url).href;
const PORT = 8000, PAGE = Symbol("page");

const pristine = document.documentElement.cloneNode(true);    // untouched copy of the page, for "Save HTML"
// Backend files: scripts with data-file or src and a type that the browser does not run
const RUNS = /^(module|importmap|speculationrules|mpy|py|(text|application)\/(x-)?(java|ecma)script)?$/i;
const scripts = (root) => [...root.querySelectorAll('script[data-file], script[type="text/x-python"], script[type="text/x-php"], script[type="text/x-node"], script[type="text/x-uksnap"]')].filter((s) => !RUNS.test(s.type));
const typeOf = (name) => ({ py: "text/x-python", php: "text/x-php", ts: "text/x-node", mts: "text/x-node", js: "text/x-node", mjs: "text/x-node", cjs: "text/x-node" })[name.split(".").pop()] ?? "text/x-uksnap";
const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((x) => x.toString(16).padStart(2, "0")).join("");
// The page is edited as text, without the backend files. MARK shows where they were
const MARK = "<!-- uksnap: backend files -->";
const TAGS = /(<!--[\s\S]*?-->|<script\b(?:"[^"]*"|'[^']*'|[^'">])*>[\s\S]*?<\/script\s*>)([ \t]*\n)?/gi;
const withoutBackend = (html) => {
  let n = 0;
  const text = html.replaceAll("\r\n", "\n").replace(TAGS, (all, tag, end = "") =>
    tag.startsWith("<!--") || !scripts(new DOMParser().parseFromString(tag, "text/html")).length ? all : n++ ? "" : MARK + end);
  return { text, n };
};
function dedent(text) {
  const lines = text.replaceAll("\r\n", "\n").replace(/^[ \t]*\n/, "").replace(/\s+$/, "\n").split("\n");
  const n = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^[ \t]*/)[0].length));
  return Number.isFinite(n) && n ? lines.map((l) => l.slice(n)).join("\n") : lines.join("\n");
}

/**
 * @param {object} o
 * @param {"python"|"node"|"php"|object} o.runtime  the language, or { name, entry, start } for your own image (see docs/runtimes.md)
 * @param {string} [o.prefix="/"] send fetch() calls whose URL starts with this to the backend
 * @param {string} [o.image]    .erofs to use instead of the one published with uksnap
 * @param {string} [o.snapshot] .snap that belongs to that .erofs (makes startup fast)
 * @param {number} [o.memory=512] in MB. Used only without a .snap
 * @param {string} [o.before]   shell command to run in /app before the backend (re)starts, such as "python manage.py migrate"
 * @param {boolean} [o.autosave=false] save the state automatically after changes. Visitors can switch it in the panel
 * @param {boolean} [o.panel=true] developer panel at the bottom of the page
 * @returns a Promise of { box, files, reload, save, run }. You can call fetch() without waiting for it
 */
export function serve({ runtime, image, snapshot, prefix = "/", memory = 512, before, autosave = false, panel = true } = {}) {
  // An edited page runs in an iframe (see render), where it uses the backend of the page around it
  const outer = window.frameElement?.uksnap;
  if (outer) {
    routeFetch(prefix, async (path, init) => {
      // Body types such as FormData belong to one window, so only plain bytes cross the border
      const q = new Request(new URL(path, document.baseURI), init), body = /^(GET|HEAD)$/.test(q.method) ? undefined : await q.arrayBuffer();
      const a = await outer.request(path, { method: q.method, headers: [...q.headers], body, redirect: q.redirect, credentials: q.credentials, signal: init?.signal });
      return Object.defineProperties(new Response([204, 205, 304].includes(a.status) ? null : a.body, { status: a.status, statusText: a.statusText, headers: [...a.headers] }),
        { url: { value: a.url }, redirected: { value: a.redirected } });
    });
    return outer.running;
  }
  const rt = typeof runtime === "object" ? runtime : RUNTIMES[runtime];
  if (!rt) throw new Error(`runtime must be one of ${Object.keys(RUNTIMES).join(", ")}, or an object`);
  // images/fastapi.* is where the Python image used to be, and existing pages still ask for it
  const moved = (u) => u && /^fastapi\.(erofs|snap)$/.test(new URL(u, document.baseURI).href.replace(here("images/"), "")) ? here("images/python." + u.split(".").pop()) : u;
  if (!image && rt.image) { image = here(`images/${rt.image}.erofs`); snapshot ??= here(`images/${rt.image}.snap`); }
  image = moved(image); snapshot = moved(snapshot);

  let box, client, busy = false, settled = false, up = false, ready = Promise.withResolvers();
  ready.promise.catch(() => {});
  const request = async (path, init) => {
    await ready.promise;
    if (/^(GET|HEAD)$/i.test(init?.method ?? "GET")) return client.fetch(path, init);
    changes++;                                        // counted on both ends, in case a save happens in between
    try { return await client.fetch(path, init); } finally { changes++; changed(); }
  };
  // Once the edited page has taken over, requests from what is left of the original page go nowhere
  routeFetch(prefix, (path, init) => frame ? new Promise(() => {}) : request(path, init));
  const files = new Map(), types = new Map();
  const ui = panel ? makePanel() : { status: (t) => console.info("[uksnap]", t), log: (t) => console.info(t.trimEnd()), files() {}, running() {}, unsaved() {}, pick: null };
  const app = { box: null, files, reload, save, run };

  // --- The page itself (HTML, CSS and scripts) ---
  // Edits are kept in localStorage, because they are needed before anything in the page runs
  const PAGE_KEY = "uksnap:page:" + location.pathname, page = { text: "", original: "", applied: "", kept: "" };
  let frame = null, loading = false, stored = null;
  try { stored = JSON.parse(localStorage.getItem(PAGE_KEY)); } catch {}
  function keepPage() {
    if (page.applied === page.original) localStorage.removeItem(PAGE_KEY);
    else localStorage.setItem(PAGE_KEY, JSON.stringify({ original: page.original, applied: page.applied }));
    page.kept = page.applied;
  }
  async function loadPage() {
    const dom = withoutBackend("<!DOCTYPE html>\n" + pristine.outerHTML.replace(/\s*<\/body>\s*<\/html>$/, "\n</body>\n</html>\n"));
    // The file as it was written is better than what the browser made of it, but it cannot be read on file:///
    const text = location.protocol === "file:" ? "" : await nativeFetch(location.href).then((r) => r.ok ? r.text() : "", () => "");
    const file = withoutBackend(text);
    page.text = page.original = page.applied = page.kept = text && file.n === dom.n ? file.text : dom.text;
    if (!stored) return;
    if (stored.original === page.original) { page.text = page.applied = page.kept = stored.applied; ui.log("Restored the edited page\n", "info"); }
    else ui.log("The page in the HTML has changed, so the saved edits to it are not used\n", "info");
    render();
  }
  // Empty this document to make room for the edited page. Linux and the panel stay
  function clearPage() {
    const elsewhere = document.implementation.createHTMLDocument("");
    for (const s of document.querySelectorAll("script")) elsewhere.adoptNode(s);      // scripts that have not run yet never will
    for (const s of document.querySelectorAll('style, link[rel~="stylesheet" i]')) s.remove();
    document.adoptedStyleSheets = [];
    for (const el of [document.documentElement, document.body]) for (const a of [...el.attributes]) el.removeAttribute(a.name);
    document.documentElement.style.colorScheme = "light dark";
    document.body.replaceChildren(...document.querySelectorAll("uksnap-panel"));
  }
  // Show the edited page in a new iframe that covers this document. Every time starts clean: no old timers, listeners or variables
  function render() {
    if (!frame) clearPage();
    const old = frame, scroll = old?.contentWindow.scrollY ?? 0;
    frame = document.createElement("iframe");
    frame.title = "Page";
    frame.style.cssText = "position: fixed; inset: 0; width: 100%; border: 0";
    frame.uksnap = { request: (path, init) => request(path, { ...init, body: init.body && new Uint8Array(init.body) }), running };
    old?.remove();
    document.body.prepend(frame);
    fit(); loading = true;
    const f = frame, w = f.contentWindow, d = f.contentDocument;
    d.open();                                         // gives the iframe the URL of this page, so relative URLs work
    w.addEventListener("error", (e) => {              // browsers count the lines from the start of the script here
      const where = e.lineno ? ` (line ${e.lineno} of ${e.filename && e.filename.split("#")[0] !== d.URL.split("#")[0] ? e.filename : "the script"})` : "";
      ui.log(`Page: ${e.message.replace("Failed to execute 'write' on 'Document': ", "")}${where}\n`, "err");
    });
    w.addEventListener("unhandledrejection", (e) => ui.log(`Page: ${e.reason}\n`, "err"));
    d.addEventListener("click", (e) => {              // links to other pages leave the iframe
      const a = e.target.closest?.("a[href]");
      if (a && !a.target && /^(https?|file):/.test(a.href) && a.href.split("#")[0] !== d.URL.split("#")[0]) a.target = "_top";
    }, true);
    f.addEventListener("load", () => {
      if (f !== frame) return;
      if (!loading) {                                 // the page has reloaded itself or moved on
        let url;
        try { url = new URL(f.contentWindow.location.href); } catch { return; }
        return url.protocol === "about:" || url.pathname === location.pathname ? render() : location.assign(url);
      }
      loading = false;
      document.title = d.title;
      w.scrollTo(0, scroll);
      announce();
    });
    d.write(page.applied);
    d.close();
  }
  function fit() { if (frame) frame.style.height = `calc(100% - ${document.querySelector("uksnap-panel")?.offsetHeight ?? 0}px)`; }
  function announce() {
    if (!up || (frame && loading)) return;            // the other one of the two calls this again
    const w = frame?.contentWindow ?? window;
    w.document.dispatchEvent(new w.CustomEvent("uksnap:ready", { detail: app, bubbles: true }));
  }
  /** Apply the edits: to the page, to the backend, or to both */
  async function apply() {
    if (busy || !box) return;
    const edited = page.text !== page.applied, done = !edited || snapshotOf() !== applied ? reload() : null;
    if (edited) { page.applied = page.text; render(); }
    if (!done) ui.status("Running (page applied)");
    changed();
    await done;
  }

  // --- Unsaved changes ---
  // Data: counts requests other than GET and HEAD, and new cookies. Code: compares the files with the version kept last (in the state or in the HTML)
  const EDITS = "/opt/uksnap/edits.json", snapshotOf = () => JSON.stringify([...files]);
  let changes = 0, savedChanges = 0, original, applied, keptCode, savable = false, saving = null, savedAt = null, leaving = false, failed = null, timer, since = 0;
  const stateChanged = () => changes !== savedChanges || applied !== keptCode;
  const unsaved = () => changes !== savedChanges || snapshotOf() !== keptCode || page.text !== page.kept;
  const worthSaving = () => stateChanged() || page.applied !== page.kept;      // code is saved once it has been applied
  function changed() {
    ui.unsaved(!!box && unsaved(), saving, savedAt);
    clearTimeout(timer);
    if (!autosave || !savable || leaving || !worthSaving() || failed === changes + applied + page.applied) { since = 0; return; }   // after a failure, wait for the next change
    since ||= performance.now();
    // Wait for a 3-second pause in the changes, but never longer than 30 seconds
    timer = setTimeout(autosaveNow, Math.max(0, Math.min(3000, since + 30000 - performance.now())));
  }
  async function autosaveNow() {
    if (busy || saving) return;                       // changed() runs again when they finish
    const at = changes + applied + page.applied;
    try { await save(stateChanged()); } catch (e) { failed = at; clearTimeout(timer); ui.status(`Auto-save failed: ${e.message}`, true); }
  }
  async function save(state = true) {                  // false: only the page
    while (saving) await saving.catch(() => {});
    if (!savable || leaving) return false;
    clearTimeout(timer);
    return saving = (async () => {
      const count = changes, code = applied;
      ui.unsaved(true, true, savedAt);
      keepPage();
      if (!state) { savedAt = new Date(); return true; }
      await box.put(EDITS, JSON.stringify({ original, applied: code, cookies: client.cookies }));
      if (!await box.save()) return false;
      savedChanges = count; keptCode = code; savedAt = new Date();
      return true;
    })().finally(() => { saving = null; since = 0; changed(); });
  }
  addEventListener("beforeunload", (e) => { if (box && !leaving && unsaved() && (panel || autosave)) { e.preventDefault(); e.returnValue = true; } });
  document.addEventListener("visibilitychange", () => { if (document.hidden && autosave && savable && worthSaving()) autosaveNow(); });

  async function loadFiles() {
    for (const s of scripts(pristine)) {
      const src = s.getAttribute("src"), name = s.dataset.file ?? src ?? rt.entry;
      types.set(name, s.type);
      if (!src) { files.set(name, dedent(s.textContent)); continue; }
      const r = await nativeFetch(src).catch(() => null);
      if (r?.ok) files.set(name, await r.text());
      else { files.set(name, ""); ui.log(`Could not read ${src}. Drop the file onto this panel\n`, "err"); }
    }
    original = applied = keptCode = snapshotOf();
    await loadPage();
    ui.files();
  }
  // Bring back the code that was applied when the state was saved, unless the code in the HTML has changed since then
  async function restoreEdits() {
    if (box.resumed !== "saved state") return;
    const saved = await box.get(EDITS).then(JSON.parse, () => null);
    client.cookies = saved?.cookies ?? [];
    if (!saved || saved.applied === original) return;
    if (saved.original !== original) return ui.log("The code in the HTML has changed, so the edits in the saved state are not used\n", "info");
    files.clear();
    for (const [name, text] of JSON.parse(saved.applied)) files.set(name, text);
    applied = keptCode = saved.applied;
    ui.files();
    ui.log("Restored the edited code from the saved state\n", "info");
  }
  async function start(b) {
    ui.status(`Starting ${rt.name} (slow, because there is no .snap)`);
    const t0 = performance.now(), dir = "/opt/uksnap/";
    for (const file of rt.runner ? [rt.runner, ...rt.extra ?? []] : [])
      if ((await b.exec(`[ -f ${dir}${file} ]`)).exitCode) await b.put(dir + file, await (await nativeFetch(here("runners/" + file))).text());
    await b.sh(`[ -r /etc/profile.d/unoci-env.sh ] && . /etc/profile.d/unoci-env.sh
      setsid ${rt.start ?? `${rt.command} ${dir}${rt.runner}`} </dev/null >/tmp/uksnap-start.log 2>&1 &
      echo $! >/tmp/uksnap-pid`);
    const r = await b.exec("while [ ! -e /run/uksnap/ready ]; do kill -0 $(cat /tmp/uksnap-pid) 2>/dev/null || exit 1; sleep 0.2; done");
    if (r.exitCode) throw new Error(`Could not start ${rt.name}. Check what is installed in the image\n` + await b.exec("cat /tmp/uksnap-start.log").then((x) => x.stdout));
    ui.log(`${rt.name} started in ${((performance.now() - t0) / 1000).toFixed(1)} s\n`, "info");
  }
  // Run a shell command in /app and show its output. Returns the exit code
  async function command(line) {
    ui.log(`$ ${line}\n`, "info");
    const r = await box.exec(`[ -r /etc/profile.d/unoci-env.sh ] && . /etc/profile.d/unoci-env.sh\n{ ${line}\n} </dev/null 2>&1`, { cwd: "/app" });
    ui.log(r.stdout + r.stderr);
    return r.exitCode;
  }
  // The small files in /app with their checksums, without what frameworks generate
  async function listing() {
    const out = await box.sh("cd /app && find . -type d \\( -name node_modules -o -name vendor -o -name __pycache__ -o -name storage -o -name cache -o -name '.?*' \\) -prune -o -type f -size -200k -exec md5sum {} + | head -n 2000");
    return new Map(out.split("\n").filter(Boolean).map((l) => [l.slice(36), l.slice(0, 32)]));
  }
  /** Run a command such as "php artisan make:model Post". Text files that it creates or changes in /app appear in the panel */
  async function run(line) {
    if (busy || !box) return;
    busy = true; ui.running(false);
    while (saving) await saving.catch(() => {});
    try {
      ui.status("Running the command");
      const before = await listing(), code = await command(line), after = await listing();
      changes++;
      // What the command wrote is already in /app, so it counts as applied
      const done = new Map(JSON.parse(applied)), added = [];
      let news = 0;
      for (const [name, sum] of after) {
        if (before.get(name) === sum) continue;
        const text = await box.get("/app/" + name);
        if (/[\0\ufffd]/.test(text) || files.get(name) === text) continue;      // not text, or nothing new
        files.set(name, text); done.set(name, text); added.push(name + "\n"); news++;
      }
      for (const name of before.keys()) if (!after.has(name) && files.delete(name)) { done.delete(name); news++; }
      if (added.length) await box.exec("cat >>/opt/uksnap/files", { input: added.join("") });
      applied = JSON.stringify([...done]);
      if (news) ui.files();
      ui.status(code ? `The command failed (exit code ${code})` : `Done${news ? `. ${news} file${news > 1 ? "s" : ""} changed in the panel` : ""}`, !!code);
      return code;
    } finally { busy = false; ui.running(true); changed(); }
  }
  async function reload() {
    if (busy || !box) return;
    busy = true; ui.running(false);
    while (saving) await saving.catch(() => {});
    const t0 = performance.now();
    up = false;
    if (settled) { ready = Promise.withResolvers(); ready.promise.catch(() => {}); settled = false; }   // pending fetches keep waiting
    ui.status("Applying");
    try {
      const code = snapshotOf();
      // Files that are gone from the page must go from /app too
      await box.exec('L=/opt/uksnap/files; [ -f $L ] && while IFS= read -r f; do rm -f "/app/$f"; done <$L; mkdir -p /opt/uksnap; cat >$L', { input: [...files.keys()].map((n) => n + "\n").join("") });
      for (const [name, text] of files) await box.put("/app/" + name, text);
      ui.log("--- applied ---\n", "info");
      if (before && await command(before)) throw new Error(`"${before}" failed. See the log`);
      if (await box.sh(`echo ${hex(32)} >/run/uksnap/ctl; cat /run/uksnap/reply`).then((t) => t.trim()) !== "ready") throw new Error("The app did not start. See the log");
      ui.status(`Running (applied in ${((performance.now() - t0) / 1000).toFixed(2)} s)`);
      applied = code;
      settled = up = true; ready.resolve();
      announce();
    } catch (e) { ui.status(e.message, true); settled = true; ready.reject(e); }
    finally { busy = false; ui.running(true); changed(); }
  }
  async function launch(img, snap) {
    box = app.box = await boot({ image: img, snapshot: snap, memory, start, status: ui.status, log: (t) => ui.log(t + "\n", "info") });
    client = new Client(box, PORT);
    savable = await box.savable();
    await box.tail("cat /run/uksnap/log", (t) => ui.log(t));
    await restoreEdits();
    client.onchange = () => { changes++; changed(); };
    await ui.booted?.(box);
    await reload();
    return app;
  }
  if (stored) clearPage();                            // before the original page gets to run
  const running = (async () => {
    await null;                                       // render() needs "running"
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
    new ResizeObserver(fit).observe(host);
    const open = (on) => { $("body").hidden = !on; $("toggle").setAttribute("aria-expanded", on); document.body.style.paddingBottom = host.getBoundingClientRect().height + "px"; };
    const label = (name) => name === PAGE ? "Page" : name;
    const show = (name) => { current = name; $("code").value = name === PAGE ? page.text : files.get(name) ?? ""; $("code").setAttribute("aria-label", label(name)); tabs(); };
    const tabs = () => $("tabs").replaceChildren(...[...files.keys(), PAGE].map((name) => {
      const b = document.createElement("button");
      b.textContent = label(name);
      if (name === PAGE) { b.className = "page"; b.title = "HTML, CSS and scripts of this page"; } b.setAttribute("aria-current", name === current); b.onclick = () => show(name);
      return b;
    }));
    const status = (t, bad = false) => { $("status").textContent = t; $("status").classList.toggle("bad", bad); if (bad) open(true); };
    const log = (text, cls = "") => {
      const el = $("log"), s = document.createElement("span");
      s.className = cls; s.textContent = text; el.append(s);
      while (el.childNodes.length > 800) el.firstChild.remove();
      el.scrollTop = el.scrollHeight;
    };
    const guard = (fn) => async (e) => { try { await fn(e); } catch (e) { status(e.message, true); } };
    $("toggle").onclick = () => open($("body").hidden);
    $("code").oninput = () => { if (current === PAGE) page.text = $("code").value; else files.set(current, $("code").value); changed(); };
    $("code").onkeydown = (e) => {
      if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.isComposing) { e.preventDefault(); $("code").setRangeText("    ", $("code").selectionStart, $("code").selectionEnd, "end"); $("code").oninput(); }
    };
    $("run").onclick = guard(apply);
    addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !$("run").disabled) { e.preventDefault(); $("run").click(); } });
    host.ondragover = (e) => { if (e.dataTransfer.types.includes("Files")) e.preventDefault(); };
    host.ondrop = async (e) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      for (const f of [...e.dataTransfer.files]) { files.set(f.name, await f.text()); show(f.name); }
      await apply();
    };
    $("add").onclick = () => {
      const name = prompt("File name")?.trim();
      if (name) { if (!files.has(name)) files.set(name, ""); show(name); changed(); }
    };
    $("save").onclick = guard(async () => {
      status("Saving the state");
      if (!await save()) return status("Saving is not available here (open the page from https or localhost). Export still works", true);
      status(unsaved() ? "State saved, but it does not include code edits that have not been applied" : "State saved. Next time the page starts from here, data and code included");
    });
    $("reset").onclick = guard(async () => {
      if (!confirm("Delete the saved state, including data such as SQLite, and the edits to this page, and start over?")) return;
      leaving = true; clearTimeout(timer);
      while (saving) await saving.catch(() => {});
      try { localStorage.removeItem(PAGE_KEY); } catch {}
      await box.reset(); location.reload();
    });
    $("export").onclick = guard(async () => {
      status("Exporting");
      const count = changes, blob = await box.snapshot();
      if (!savable) savedChanges = count;             // the file is the only way to keep the data here
      changed();
      download(blob, `${rt.image ?? "uksnap"}.snap`);
      status(`Exported a .snap (${(blob.size / 1048576).toFixed(0)} MB). It includes any data entered so far`);
    });
    const history = []; let at = 0;
    $("command").onkeydown = guard(async (e) => {
      const el = $("command"), line = el.value.trim();
      if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); at = Math.min(Math.max(at + (e.key === "ArrowUp" ? -1 : 1), 0), history.length); el.value = history[at] ?? ""; }
      if (e.key !== "Enter" || e.isComposing || e.ctrlKey || e.metaKey || !line || busy) return;
      at = history.push(line); el.value = "";
      await run(line);
      el.focus();
    });
    $("html").onclick = guard(async () => {
      for (const [name, text] of files) if (/<(?:\/script|!--)/i.test(text)) throw new Error(`${name} contains a closing script tag or an HTML comment, so it cannot be embedded in HTML`);
      const attr = (t) => t.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
      const code = [...files].map(([name, text]) => `<script type="${attr(types.get(name) || typeOf(name))}" data-file="${attr(name)}">\n${text}</script>`).join("\n");
      // If the marker is gone, the start of the first script or the end of the head will do
      const at = page.text.includes(MARK) ? page.text.indexOf(MARK) : page.text.search(/<script\b|<\/head>|<body\b|$(?![\s\S])/i);
      const html = page.text.slice(0, at) + code + (page.text.startsWith(MARK, at) ? page.text.slice(at + MARK.length) : "\n" + page.text.slice(at));
      download(new Blob([html], { type: "text/html" }), decodeURIComponent(location.pathname.split("/").pop()) || "index.html");
      page.kept = page.text;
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
      files: () => show(current === PAGE || files.has(current) ? current : files.keys().next().value ?? PAGE),
      running: (on) => { for (const id of ["run", "save", "export", "command"]) $(id).disabled = !on; },
      booted: async (b) => {
        $("reset").hidden = !stored && !await b.saved();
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
#tabs { display: flex; flex-wrap: wrap; gap: 2px; padding: 4px; } #tabs button { border-color: transparent; font-family: var(--mono); } #tabs button.page { font-family: inherit; margin-left: auto; } #tabs button[aria-current=true] { background: var(--sel); }
#code { width: 100%; border: 0; border-top: 1px solid var(--line); resize: none; padding: 8px 12px; background: none; color: inherit; font: 13px/1.6 var(--mono); white-space: pre; overflow: auto; }
#right { display: grid; grid-template-rows: minmax(0, 1fr) auto; min-width: 0; min-height: 0; }
#command { font: 12px/1.5 var(--mono); color: inherit; background: none; border: 0; border-top: 1px solid var(--line); padding: 6px 12px; min-width: 0; }
#log { margin: 0; padding: 8px 12px; overflow: auto; font: 12px/1.5 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; } .info { color: var(--sub); } .err { color: var(--err); }
@media (max-width: 700px) { #body { grid-template-columns: minmax(0, 1fr); grid-template-rows: 3fr 2fr; height: 60vh; } #edit { border-right: 0; border-bottom: 1px solid var(--line); min-height: 0; } }
</style>
<div id="bar">
  <button id="toggle" aria-expanded="false" aria-controls="body">Code &amp; log</button>
  <span id="status" role="status">Preparing</span>
  <button id="pick" class="main" hidden>Choose files</button>
  <button id="run" class="main" disabled title="Ctrl+Enter">Apply</button>
  <button id="add">Add file</button>
  <button id="html" title="Download this page with your edited code in it">Save HTML</button>
  <span id="state"></span>
  <label id="autolabel" title="Save the state automatically a few seconds after each change"><input id="auto" type="checkbox">Auto-save</label>
  <button id="save" disabled title="Save the running Linux and its data in the browser, along with your edits to the code and the page, and start from it next time">Save state</button>
  <button id="reset" hidden>Start over</button>
  <button id="export" disabled title="Download the current state as a .snap file">Export</button>
</div>
<div id="body" hidden><div id="edit"><div id="tabs"></div><textarea id="code" spellcheck="false"></textarea></div><div id="right"><pre id="log" tabindex="0" aria-label="Log"></pre><input id="command" disabled spellcheck="false" autocomplete="off" aria-label="Command" placeholder="$ command to run in /app"></div></div>`;
