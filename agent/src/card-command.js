import { LocalStateError } from './config.js';

const invalid = () => new LocalStateError('invalid_input', 'invalid card command');

export async function cardCommand([operation, id], flags, readInput) {
  if (operation === 'events' && id === undefined && typeof flags.json !== 'string'
      && ['to', 'revision', 'place', 'size', 'save-layout'].every(name => flags[name] === undefined)) return { events: true };
  if (flags.card !== undefined) throw invalid();
  if (operation === 'signal' && id === undefined && typeof flags.json === 'string'
      && ['wait', 'revision', 'place', 'size', 'save-layout'].every(name => flags[name] === undefined)) {
    try { return { signal: JSON.parse(await readInput(flags.json)) }; } catch (error) { throw error instanceof SyntaxError ? invalid() : error; }
  }
  if ((flags.size !== undefined || flags['save-layout'] !== undefined) && flags.place === undefined
      || flags.place !== undefined && operation !== 'set') throw invalid();
  if (operation === 'result' && id && flags.revision === undefined && flags.wait === undefined && typeof flags.json !== 'string') {
    return { resultId: id };
  }
  if (operation === 'set' && id === undefined && flags.revision === undefined && typeof flags.json === 'string') {
    const rawCard = await readInput(flags.json);
    try { JSON.parse(rawCard); } catch { throw invalid(); }
    return { rawCard };
  }
  if (operation === 'remove' && id && /^\d+$/.test(flags.revision ?? '') && typeof flags.json !== 'string') {
    const revision = Number(flags.revision);
    if (Number.isSafeInteger(revision)) return { body: { remove: { id, revision } } };
  }
  throw invalid();
}
