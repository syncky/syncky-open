const GLASS_ML = 250;
const GOAL_ML = 2000;
const emoji = ["🌻", "🐳", "🍓", "🌈", "🐝", "🌵", "🦊", "🍉", "🐢", "🚀"];

export function water(at) {
  return { op: "write", type: "dietary_water", value: GLASS_ML / 1000, unit: "L", start: at, end: at };
}

export function demoCard(previous) {
  const choices = emoji.filter((item) => item !== previous);
  const value = choices[Math.floor(Math.random() * choices.length)];
  const blocks = [{ t: "value", value }];
  return { id: "demo", title: "Demo widget", summary: value, compact: blocks, expanded: blocks };
}

export function waterCard(entries) {
  const value = entries.length * GLASS_ML;
  const label = `Goal ${GOAL_ML.toLocaleString("en-US")} mL`;
  const percent = Math.round(value * 100 / GOAL_ML);
  const compact = [
    { t: "value", value: String(value), unit: "mL" },
    { t: "progress", items: [{ label, value: percent, max: 100, unit: "%" }] },
  ];
  if (entries.length) {
    const time = new Date(Math.max(...entries)).toLocaleTimeString(undefined, { timeStyle: "short" });
    compact.push({ t: "text", text: `Last at ${time}` });
  }
  return {
    id: "water", title: "Water today", icon: "chart", tint: "blue", summary: `${value} mL this session`,
    compact, expanded: [...compact, { t: "text", text: "Only water logged from this demo page during this session counts." }],
  };
}

export function homeAction(widget) {
  if (!widget) return { op: "action", type: "home", changes: [{ op: "status" }] };
  const size = widget === "card:demo" ? "compact" : "expanded";
  return { op: "action", type: "home", changes: [{ op: "add", widget, size, ...(widget.startsWith("card:") && { first: true }) }] };
}

function refusal({ button, feature, reason, detail, opens }) {
  const code = detail ?? reason;
  const name = feature === "card" || code === "cards_off" ? "Cards" : "Arrange Home";
  switch (code) {
    case "feature_off":
    case "cards_off":
    case "action_off":
      if (!feature) return "Allow this agent to write water in Syncky.";
      if (opens !== undefined) {
        const date = new Date(opens).toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" });
        return `${name} ${name === "Cards" ? "open" : "opens"} on ${date}. Try again then.`;
      }
      const next = button === "water" || (button === "demo" && feature === "home")
        ? "The demo will add the card to Home automatically." : "Then press the button again.";
      return `In Syncky, open Settings › Home › Agents, choose this agent and turn on ${name}. ${next}`;
    case "plan_required":
    case "needs_agent_toolkit": return "The plan on this iPhone doesn’t include this feature.";
    case "health_widgets_off": return "Turn on Your data on Home in Syncky.";
    case "unsupported_on_device": return "This iPhone can’t log water.";
    case "healthkit_denied": return "Allow Syncky to write water in Apple Health.";
    case "end_in_future": return "Check this computer’s clock and try again.";
    case "conflict": return "Home changed. Try again.";
    case "unknown_widget": return "The widget is no longer available. Try again.";
    case "type_not_allowed":
    case "type_not_in_scope":
      if (code === "type_not_allowed" && feature === "card") return "The iPhone did not save the card. Try again.";
      return feature ? `Allow ${name} for this agent in Syncky.` : "Allow this agent to write water in Syncky.";
    case "declined_by_user":
    case "declined": return "You declined the request.";
    case "hold_expired":
    case "expired": return "The request expired.";
    case "replaced": return "A newer request replaced this one.";
    case "withdrawn":
    case "closed": return "The request was closed.";
    case "paused": return "Resume this agent in Syncky.";
    case "value_out_of_range": return "The amount was outside the allowed range.";
    case "stale_revision": return "The iPhone already has a newer card.";
    case "unknown_recipient": return "The iPhone left the demo.";
    case "refused": return "The iPhone refused the request.";
    default: return `The request couldn’t be completed. [${code ?? "unknown"}]`;
  }
}

function progress(c) {
  switch (c.state) {
    case "deleted_by_user": return "The entry was deleted in Apple Health.";
    case "queued": return c.retryAt ? "The demo will try again automatically." : "Queued.";
    case "pending": return "Sending…";
    case "sent": return "Sent. Waiting for the iPhone.";
    case "awaiting_user": return "Waiting for you on the iPhone. Open Syncky and answer the request.";
    case "uncertain": return "Delivery uncertain. Check your connection and the iPhone before trying again.";
    case "not_sent":
      if (c.retry !== undefined) return `Not sent. Try again in ${c.retry} s.`;
      return `Not sent. ${refusal(c)}`;
    case "expired": return "The request expired.";
    case "rejected": return refusal(c);
    case "applied":
      if (c.widget === "steps") return "Steps is on Home.";
      if (c.widget === "sleep") return "Sleep is on Home.";
      return "The widget is on Home.";
  }
}

function widgetStatus(history, commands) {
  const card = history.findLast((c) => c.feature === "card");
  const home = history.findLast((c) => c.feature === "home");
  const request = card && card.state !== "applied" ? card : home;
  if (request?.removed) return "The card was removed from Home.";
  if (!request) return card ? "The card is on the iPhone." : "";
  if (request.state === "both_present" || (request.widget === "sleep" && (request.detail ?? request.reason) === "already_on_home")) {
    return "Steps and Sleep are already on Home. If you can’t see them, check Edit Home.";
  }
  const stored = card?.state === "applied" && request.state !== "applied" ? "The card is on the iPhone. " : "";
  const prefix = request.widget === "sleep" ? "Steps is already on Home. " : stored;
  if (home?.state === "queued" && commands.some((c) => c.widget && c.state === "awaiting_user")) {
    return prefix + "Answer the earlier request on the iPhone first.";
  }
  if (request.button === "home" && !request.widget && ["pending", "sent", "waiting_snapshot"].includes(request.state)) {
    return "Checking Home…";
  }
  if (request.button === "water" && ["not_sent", "rejected", "expired"].includes(request.state)) {
    const reason = request.state === "not_sent" ? refusal(request) : progress(request);
    return stored + "The water card is not on Home yet: " + reason;
  }
  return prefix + progress(request);
}

export function status(commands, button) {
  const history = commands.filter((c) => c.button === button);
  if (!history.length) return "Ready.";
  const widget = widgetStatus(history, commands);
  if (button !== "water") return widget;

  const writes = history.filter((c) => !c.feature);
  const count = writes.filter((c) => c.state === "applied").length;
  const latest = writes.at(-1);
  if (!count) return progress(latest);
  const total = `${count} ${count === 1 ? "glass" : "glasses"}, ${count * GLASS_ML} mL.`;
  const current = latest.state === "applied" ? "" : progress(latest);
  return ["Logged in Apple Health.", total, widget, current].filter(Boolean).join(" ");
}
