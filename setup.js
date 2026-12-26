// Run setup.sh inside the booted Linux and wait until it finishes (used by both build/ and tools/)
//   - runs as root, with the ENV and WORKDIR of the image
//   - background processes (&) keep running after it finishes
//   - complete lines of output are passed to log; a non-zero exit code throws
const DIR = "/tmp/uksnap-setup";
export async function runSetup(vm, script, { log = () => {}, minutes = 15 } = {}) {
  const sh = (s, args = [], input) => vm.exec("sh", ["-c", s, "sh", ...args], { user: "root", ...(input != null && { input }) });
  const put = await sh(`rm -rf ${DIR} && mkdir -p ${DIR} && cat > ${DIR}/setup.sh && chmod +x ${DIR}/setup.sh && : > ${DIR}/log`, [], script.replaceAll("\r\n", "\n"));
  if (put.exitCode) throw new Error(put.stderr);
  await sh(`[ -r /etc/profile.d/unoci-env.sh ] && . /etc/profile.d/unoci-env.sh
    cd "$(cat /etc/uksnap-workdir 2>/dev/null || echo /)"
    setsid sh -c '${DIR}/setup.sh; echo $? > ${DIR}/exit.tmp; mv ${DIR}/exit.tmp ${DIR}/exit' </dev/null >${DIR}/log 2>&1 &`);
  const limit = performance.now() + minutes * 60000;
  for (let lines = 0, wait = 50; ; wait = Math.min(wait * 1.5, 500)) {
    const code = (await sh(`cat ${DIR}/exit 2>/dev/null`)).stdout.trim();
    let text = (await sh(`tail -n +${lines + 1} ${DIR}/log`)).stdout;
    if (!code) text = text.slice(0, text.lastIndexOf("\n") + 1);    // leave an unfinished line for the next round
    if (text) { log(text.replace(/\n$/, "")); lines += text.split("\n").length - 1; }
    if (code === "0") return;
    if (code) throw new Error(`setup.sh failed (exit code ${code})`);
    if (performance.now() > limit) throw new Error(`setup.sh did not finish within ${minutes} minutes. Run servers in the background with "&"`);
    await new Promise((r) => setTimeout(r, wait));
  }
}
