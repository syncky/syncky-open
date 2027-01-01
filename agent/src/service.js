import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { scripts } from "./embedded-scripts.js";

const SUPERVISORS = ["launchd", "systemd", "s6", "none"];
const GATEWAYS = ["hermes", "openclaw", "none"];
export const SERVICE_MODES = ["install", "verify", "remove"];
const KINDS = {
  service: {
    targets: SUPERVISORS, field: "supervisor",
    results: {
      install: ["service-installed", "service-reused", "service-unavailable"],
      verify: ["service-running", "service-stopped", "service-not-found", "service-unverified"],
      remove: ["service-removed", "service-not-found", "service-remove-failed"],
    },
  },
  scheduler: {
    targets: GATEWAYS, field: "gateway",
    results: {
      install: ["scheduler-installed", "scheduler-reused", "scheduler-unavailable"],
      verify: ["scheduler-registered", "scheduler-not-found", "scheduler-unverified"],
      remove: ["scheduler-removed", "scheduler-not-found", "scheduler-remove-failed"],
    },
  },
};
const RUN_TIMEOUT_MS = 300_000;
const RESULT_GRACE_MS = 1000;
const KILL_GRACE_MS = 15_000;
const npxPathEntry = /[/\\]_npx[/\\]|[/\\]node-gyp-bin$/;

export function serviceScript(kind) {
  if (!Object.hasOwn(KINDS, kind)) throw new TypeError("unknown service kind");
  return scripts?.[kind] ?? (readFileSync(new URL("./find-node.sh", import.meta.url), "utf8") + readFileSync(new URL(`./${kind}.sh`, import.meta.url), "utf8"));
}

export function runServiceScript(kind, mode, { env, script = serviceScript(kind), timeoutMs = RUN_TIMEOUT_MS, killGraceMs = KILL_GRACE_MS }) {
  const spec = KINDS[kind], allowed = mode === "refresh" ? [] : spec.results[mode];
  if (!allowed) throw new TypeError("unknown service mode");
  const fallback = { result: allowed.at(-1), [spec.field]: "none" };
  const runEnv = env.PATH === undefined ? env : { ...env, PATH: env.PATH.split(":").filter(entry => !npxPathEntry.test(entry)).join(":") || "/usr/bin:/bin" };
  return new Promise(resolve => {
    let child, output = "", done = false, exitCode, timedOut = false, timer, killTimer;
    const finish = outcome => {
      if (done) return;
      done = true; clearTimeout(timer); clearTimeout(killTimer); child?.stdout?.destroy(); resolve(outcome);
    };
    const settle = () => {
      if (timedOut || exitCode !== 0) return finish(fallback);
      if (kind === "scheduler" && mode === "remove" && output === "scheduler-removed openclaw hermes\n") {
        return finish({ result: "scheduler-removed", gateway: "openclaw", gateways: ["openclaw", "hermes"] });
      }
      const match = /^([a-z-]+) ([a-z0-9]+)\n$/.exec(output);
      finish(match && allowed.includes(match[1]) && spec.targets.includes(match[2]) ? { result: match[1], [spec.field]: match[2] } : fallback);
    };
    try {
      child = spawn("/bin/sh", ["-c", script, `syncky-${kind}`, mode], { env: runEnv, stdio: ["ignore", "pipe", "ignore"], detached: true });
    } catch {
      finish(fallback);
      return;
    }
    child.on("error", () => finish(fallback));
    if (!child.stdout) return;
    const signalGroup = signal => { try { process.kill(-child.pid, signal); } catch { child.kill(signal); } };
    timer = setTimeout(() => {
      timedOut = true;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => { signalGroup("SIGKILL"); finish(fallback); }, killGraceMs);
    }, timeoutMs);
    child.stdout.setEncoding("utf8").on("error", () => {}).on("end", () => { if (exitCode !== undefined) settle(); })
      .on("data", chunk => { output += chunk; if (exitCode !== undefined && output.includes("\n")) settle(); });
    child.on("exit", code => {
      exitCode = code;
      if (timedOut || output.includes("\n") || child.stdout.readableEnded) settle();
      else setTimeout(settle, RESULT_GRACE_MS).unref();
    });
  });
}
