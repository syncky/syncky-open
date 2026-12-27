import { qrSvg } from "./qr.mjs";
import { DemoSession } from "./session.mjs";
import { status } from "./actions.mjs";
import { pairView } from "./view.mjs";

const RELAY = __SYNCKY_RELAY__;
const HOME_OPENS = __SYNCKY_HOME_OPENS__;

const $ = (id) => document.getElementById(id);
const text = (id, value) => {
  $(id).textContent = value;
};
const show = (id, visible) => {
  $(id).hidden = !visible;
};

function supported(scope = globalThis) {
  return !!(scope.isSecureContext && scope.crypto?.subtle && typeof scope.crypto.getRandomValues === "function" && typeof Object.hasOwn === "function" && typeof Array.prototype.at === "function");
}

const PHASES = {
  idle: "Not started",
  starting: "Registering with the relay…",
  pairing: "Waiting for an iPhone to scan the code",
  joined: "iPhone joined. On the iPhone, pick the last group of the code below.",
  confirmed: "Paired: data shows below as the iPhone syncs",
  expired: "The pairing code expired",
  phone_left: "The iPhone left",
  ending: "Leaving the demo hub…",
  leave_failed: "Could not leave the demo hub",
  ended: "Ended",
  error: "Stopped",
};

const buttons = ["water", "home", "demo"];

let lastUri = null;

function render(state) {
  const pair = pairView(state);
  text("countdown", state.countdown ?? "");
  text("phase", PHASES[state.phase] ?? state.phase);
  text("hub", state.hubId ?? "none yet");
  text("hub-state", state.hubState ?? "not yet available");
  text("phone", state.phone ? `${state.phone.name} (${state.phone.id})` : "none");
  text("notice", state.notice ?? "");
  text("error", state.error ?? "");
  show("start", state.phase === "idle");
  show("pair", pair.showPair);
  show("pair-title", pair.showQr);
  show("qr", pair.showQr);
  show("pair-link", pair.showLink);
  text("code", pair.code);
  show("again", state.phase === "expired" || state.phase === "phone_left");
  show("live", state.phase !== "idle");
  show("end-button", !["ended", "error"].includes(state.phase));
  show("writes", state.phase === "confirmed");
  if (pair.uri && pair.uri !== lastUri) {
    lastUri = pair.uri;
    $("qr").replaceChildren(qrSvg(document, pair.uri, "Pairing code for the Syncky app"));
    $("link").href = pair.uri;
    text("link", pair.uri);
  }
  if (!pair.uri) {
    lastUri = null;
    $("qr").replaceChildren();
    $("link").href = "#";
    text("link", "pairing link");
  }
  for (const button of buttons) {
    const line = status(state.commands, button);
    if ($(`${button}-status`).textContent !== line) text(`${button}-status`, line);
  }
  for (const button of ["home", "demo"]) show(`${button}-opens`, HOME_OPENS !== null && Date.now() < HOME_OPENS);
  text("count", String(state.samples.length));
  $("samples").replaceChildren(
    ...state.samples.map((s) => {
      const tr = document.createElement("tr");
      const cells = s.stat ? [s.type, `${s.start} – ${s.end}`, `${s.stat} ${s.value} ${s.unit}`] : [s.type, s.time, s.value];
      for (const value of cells) {
        const td = document.createElement("td");
        td.textContent = value;
        tr.append(td);
      }
      return tr;
    }),
  );
}

function main() {
  if (!supported()) {
    show("unsupported", true);
    show("start", false);
    return;
  }
  const session = new DemoSession({ relay: RELAY, onChange: render });
  if (HOME_OPENS !== null) {
    const date = new Date(HOME_OPENS).toLocaleDateString("en-US", { dateStyle: "long", timeZone: "UTC" });
    for (const button of ["home", "demo"]) text(`${button}-opens-date`, date);
  }
  render(session.state);
  $("start-button").addEventListener("click", () => session.start());
  $("again-button").addEventListener("click", () => session.pairAgain());
  $("end-button").addEventListener("click", () => session.end());
  for (const kind of buttons) $(`write-${kind}`).addEventListener("click", () => session.write(kind));
  addEventListener("pagehide", () => session.leaveOnUnload());
  // A page restored from the back-forward cache already left its hub on pagehide.
  addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
}

if (typeof document !== "undefined") main();
