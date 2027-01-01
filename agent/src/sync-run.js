import { isTimestamp } from "./encoding.js";

const cause = value => typeof value === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(value);
const utc = value => isTimestamp(value) && /(?:[Zz]|\+00:00)$/.test(value);
const fields = ["started_by", "joined_by", "started_at", "push_sent_at", "app_at_start", "app_now", "process_age_s", "app"];

export function validSyncRun(run) {
  if (!run || typeof run !== "object" || Array.isArray(run)) return false;
  const { started_by, joined_by, started_at, push_sent_at, app_at_start, app_now, process_age_s, app } = run;
  return cause(started_by) && utc(started_at)
    && (push_sent_at === undefined || utc(push_sent_at))
    && (joined_by === undefined || (Array.isArray(joined_by) && joined_by.length > 0 && joined_by.length <= 8
      && joined_by.every(cause) && !joined_by.includes(started_by) && new Set(joined_by).size === joined_by.length))
    && ["on_screen", "background", "just_started"].includes(app_at_start)
    && ["on_screen", "background"].includes(app_now)
    && Number.isInteger(process_age_s) && process_age_s >= 0 && process_age_s <= 31536000
    && (app === undefined || (typeof app === "string" && app.length > 0 && [...app].length <= 40));
}

export function lastSyncReport(run, receivedAt) {
  if (!validSyncRun(run)) return undefined;
  return { ...Object.fromEntries(fields.filter(key => run[key] !== undefined).map(key => [key, run[key]])), received_at: receivedAt };
}

export const validLastSync = value => validSyncRun(value) && utc(value.received_at);
