import { COMMAND_ID_RE, uuidv7 } from './ids.js';

const WORKOUT_ID_RE = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;

export function ratingProblem({ workout_id, score, activity_id, command_id, version }) {
  if (typeof workout_id !== 'string' || !WORKOUT_ID_RE.test(workout_id)) return 'workout';
  if (!Number.isInteger(score) || score < 1 || score > 10) return 'score';
  if (activity_id !== undefined && (typeof activity_id !== 'string' || !WORKOUT_ID_RE.test(activity_id))) return 'activity';
  if (command_id !== undefined && (typeof command_id !== 'string' || !COMMAND_ID_RE.test(command_id))) return 'command-id';
  if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) return 'version';
  return null;
}

function ratingInner({ workout_id, score, activity_id, replace, command_id, version }, newId = uuidv7) {
  const command = {
    command_id: command_id ?? `rate_${newId()}`, version: version ?? 1, op: 'write', type: 'workout_effort_score',
    value: score, workout: workout_id,
    ...(activity_id !== undefined && { activity: activity_id }),
    ...(replace === true && { replace: true }),
  };
  return { v: 1, type: 'commands', commands: [command] };
}

export async function sendRating(send, args, newId) {
  const inner = ratingInner(args, newId);
  const { command_id, version } = inner.commands[0];
  return { command_id, version, ...(await send({ type: 'commands', inner, to: args.to })) };
}
