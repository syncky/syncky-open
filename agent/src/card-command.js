import { LocalStateError } from './config.js';

const invalid = () => new LocalStateError('invalid_input', 'invalid card command');

export async function cardCommand([operation, id], flags, readInput) {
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
