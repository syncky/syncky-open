import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";


export function tempDir(prefix = "syncky-agent-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function homeWaiters(homes) {
  const { COLUMNS, PS_PERSONALITY, COMMAND_MODE, ...env } = process.env;
  let listed;
  for (const ps of ["/bin/ps", "/usr/bin/ps", "ps"]) {
    listed = spawnSync(ps, ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8", timeout: 5000, env });
    if (listed.error?.code !== "ENOENT") break;
  }
  if (listed.error?.code === "ENOENT") return [];
  if (listed.status !== 0) throw new Error("cannot list processes to stop pair waiters");
  return listed.stdout.split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) return [];
    const command = match[2].startsWith(`${process.execPath} `) ? process.execPath : match[2].split(/\s+/)[0];
    if (!/(?:^|\/)node[^/]*$/.test(command)) return [];
    const args = `${match[2].slice(command.length)} `;
    return homes.some(home => {
      const at = args.indexOf(` --home ${home} `);
      return at >= 0 && args.indexOf(" pair-waiter ", at + home.length + 8) >= 0;
    }) ? [Number(match[1])] : [];
  });
}

function homeSpellings(home) {
  const spellings = new Set([resolve(home)]);
  try { spellings.add(realpathSync(home)); } catch {}
  for (const path of [...spellings]) {
    if (path.startsWith("/private/")) spellings.add(path.slice("/private".length));
    else if (/^\/(?:var|tmp|etc)\//.test(path)) spellings.add(`/private${path}`);
  }
  return [...spellings];
}

// `pair` starts a detached pair waiter that keeps writing into the home, so removing the home under it races (ENOTEMPTY).
export function stopPairWaiters(home, timeoutMs = 5000) {
  const homes = homeSpellings(home);
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    const deadline = Date.now() + timeoutMs;
    for (let pids = homeWaiters(homes); pids.length; pids = homeWaiters(homes)) {
      if (Date.now() > deadline) break;
      for (const pid of pids) { try { process.kill(pid, signal); } catch {} }
      pause(50);
    }
  }
  if (homeWaiters(homes).length) throw new Error(`pair waiter still running in ${home}`);
}

export function tempHome() {
  const { dir, cleanup } = tempDir();
  const home = join(dir, "home");
  return { root: dir, home, cleanup: () => { stopPairWaiters(home); cleanup(); } };
}

// fs.cpSync on Linux (Node 22.18) creates copied directories with the umask mode, which privateStat rejects.
export function copyPrivateHome(source, target) {
  const st = lstatSync(source);
  if (st.isDirectory()) {
    mkdirSync(target, { mode: 0o700 });
    chmodSync(target, 0o700);
    for (const name of readdirSync(source)) copyPrivateHome(join(source, name), join(target, name));
  } else if (st.isFile()) copyFileSync(source, target);
  else throw new Error(`unexpected entry in home: ${source}`);
  chmodSync(target, st.mode & 0o7777);
}

export const fileMode = (st) => st.mode & 0o777;

export function captureStream() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    get text() {
      return chunks.join("");
    },
  };
}

export async function runCli(argv, { env = {}, ...opts } = {}) {
  const { main } = await import("../../src/cli.js");
  const stdout = captureStream();
  const stderr = captureStream();
  const sleeps = [];
  const code = await main(argv, {
    env,
    stdout,
    stderr,
    WebSocket: null,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    spawn: () => ({ once() {}, unref() {} }),
    ...opts,
  });
  return { code, stdout: stdout.text, stderr: stderr.text, sleeps };
}

export async function waitFor(check, { timeoutMs = 5000, intervalMs = 10, what = "condition", sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now } = {}) {
  const deadline = now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(intervalMs);
  }
}

export async function freePort() {
  const { createServer } = await import("node:net");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}
