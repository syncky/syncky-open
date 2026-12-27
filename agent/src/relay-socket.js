import { RETRY_POLICY } from "./transport-time.js";

const HANDSHAKE_MS = 15_000;
const PING_MS = 30_000;
const MAX_ATTEMPTS = 3;
const MAX_TIMER_MS = 2 ** 31 - 1;
const OPEN = 1;
const USE_POLLING = 4403;
const REPLACED = 4409;

export function createRelaySocket({ connect, onWake, onEnvelope, canConnect = () => true, reclaimReplaced = false, retryFirstSync = false, alwaysOn = false, signal, now = Date.now, random = Math.random, timers = globalThis }) {
  let socket, listeners, timer, stopped = false, healthy = false, attempts = 0, owed = true;
  let firstSync = false, passReady = false, retryAt, retryNotBefore = 0;

  function schedule(callback, ms) {
    timers.clearTimeout(timer);
    timer = timers.setTimeout(callback, ms);
  }

  function disconnect(keepFirstSync = false) {
    timers.clearTimeout(timer);
    const closing = socket;
    socket = undefined;
    healthy = false;
    passReady = false;
    firstSync = keepFirstSync;
    listeners?.abort();
    try { closing?.close(); } catch {}
  }

  function stop() {
    stopped = true;
    signal?.removeEventListener("abort", stop);
    disconnect();
  }

  function scheduleRetry() {
    const delay = Math.max(retryAt, retryNotBefore) - now();
    if (delay > MAX_TIMER_MS) schedule(scheduleRetry, MAX_TIMER_MS);
    else schedule(open, Math.max(0, delay));
  }

  function failed(code, reason) {
    const terminal = [1008, 4401].includes(code);
    const retry = (alwaysOn ? !terminal : attempts < MAX_ATTEMPTS && (!firstSync || (retryFirstSync && !terminal)))
      && code !== USE_POLLING && (code !== REPLACED || reclaimReplaced);
    const interruptedFirstSync = firstSync && !terminal;
    disconnect(retry && retryFirstSync && interruptedFirstSync);
    if (retry) {
      owed = true;
      const { baseMs, factor, capMs } = RETRY_POLICY;
      retryAt = now() + Math.floor(random() * Math.min(capMs, baseMs * factor ** (attempts - 1)));
      scheduleRetry();
    }
    const end = code === USE_POLLING ? (reason === "first_sync_done" ? "first_sync_done" : "polling")
      : interruptedFirstSync ? "first_sync_interrupted"
      : !retry || (!alwaysOn && [1000, 1008, 4401].includes(code)) ? "socket_closed" : undefined;
    onWake("failure", end);
  }

  function sendPassFrame(frame) {
    try {
      if (socket?.readyState !== OPEN) return false;
      socket.send(frame);
      return true;
    } catch { return false; }
  }

  function open() {
    retryAt = undefined;
    if (stopped || signal?.aborted || !canConnect(attempts > 0)) return;
    owed = false;
    attempts++;
    try { socket = connect(); }
    catch { failed(); return; }
    const connected = socket;

    let waitingForPong = false, missedPongs = 0, announcedFirstSync = false;
    function ping() {
      if (waitingForPong && ++missedPongs >= 2) { failed(); return; }
      waitingForPong = true;
      try { socket.send("ping"); }
      catch { failed(); return; }
      if (healthy) schedule(ping, PING_MS);
    }

    function subscribed() {
      healthy = true;
      if (alwaysOn) attempts = 1;
      schedule(ping, PING_MS);
      onWake("subscribed");
    }

    listeners = new AbortController();
    const options = { signal: listeners.signal };
    function failActive(code, reason) {
      // A failed native handshake can report another error while closing.
      if (!options.signal.aborted) failed(code, reason);
    }
    socket.addEventListener("open", () => {
      // A refused always-on upgrade can open before delivering 4403.
      if (alwaysOn) ping();
      else subscribed();
    }, { ...options, once: true });
    socket.addEventListener("message", ({ data }) => {
      if (data === "pong") { waitingForPong = false; missedPongs = 0; }
      if (!healthy && alwaysOn && (data === "pong" || data === "changed")) subscribed();
      else if (healthy && data === "changed") onWake("hint");
      if (healthy && data === "first_sync" && !announcedFirstSync) {
        announcedFirstSync = true;
        // A heartbeat before relay-initiated close avoids workerd's idle close delay.
        if (!waitingForPong) ping();
        if (healthy) firstSync = true;
      }
      if (onEnvelope && healthy && announcedFirstSync) {
        if (data === "pass_offer") {
          passReady = sendPassFrame("pass_ready");
          if (!passReady) failActive();
        } else if (passReady && typeof data === "string" && data.startsWith("{")) {
          onEnvelope(data, connected);
        }
      }
    }, options);
    connected.addEventListener("error", () => failActive(), options);
    connected.addEventListener("close", ({ code, reason }) => failActive(code, reason), options);
    schedule(() => failed(), HANDSHAKE_MS);
  }

  signal?.addEventListener("abort", stop, { once: true });
  return {
    get healthy() { return healthy; },
    get firstSync() { return firstSync; },
    ack(msgId, token) {
      if (token === socket && passReady && typeof msgId === "string") sendPassFrame(`ack ${msgId}`);
    },
    refusePass(token) {
      if (socket && token === socket) failed();
    },
    start() {
      if (!owed || retryAt !== undefined || stopped) return;
      if (now() >= retryNotBefore) open();
      else { retryAt = now(); scheduleRetry(); }
    },
    deferRetriesUntil(at) {
      if (stopped || !(at > retryNotBefore)) return;
      retryNotBefore = at;
      if (retryAt !== undefined) scheduleRetry();
    },
    stop,
  };
}
