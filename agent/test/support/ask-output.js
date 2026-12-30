import { cipherEntries, updateHomeState } from '../../src/home-state.js';
import { commandReceiveHome } from './command-phone.js';
import { keys } from './thin-transport.js';

const question = ['ask', 'Which one?', '--option', 'Blue', '--option', 'Green', '--text'];
const answers = {
  option: { option: { index: 2, label: 'Green' } },
  text: { text: 'Neither' },
  cut: { text: 'Neither', text_truncated: true },
};
const cases = {
  plain: [[]], plain_json: [['--json']],
  option: [['--wait'], answers.option], option_json: [['--wait', '--json'], answers.option],
  text: [['--wait'], answers.text], text_json: [['--wait', '--json'], answers.text], cut: [['--wait'], answers.cut],
  refused_later: [['--wait', '--json', '--expires-in', '5m']],
  expired: [['--wait'], undefined, { status: 'rejected', reason: 'invalid', detail: 'expired' }],
  expired_json: [['--wait', '--json'], undefined, { status: 'rejected', reason: 'invalid', detail: 'expired' }],
};

// What a program reads from ask, with the values that differ in every run replaced.
export async function askOutputs(t) {
  const outputs = {};
  for (const [name, [flags, answer, ack = { status: 'applied' }]] of Object.entries(cases)) {
    const phone = commandReceiveHome(t);
    updateHomeState(phone.home, state => Object.assign(state.members[keys.dev1.member_id], { actions: ['notification', 'question'], actions_seq: 1 }));
    const asked = () => cipherEntries(phone.home, 'outbox').at(-1).response_waits[0].command_id;
    let polled = 0, seq = 10;
    const steps = [...(answer ? [() => phone.deliverInner(++seq, { v: 1, type: 'question_answer', command_id: asked(), version: 1, answered_at: 1793880000, ...answer })] : []),
      () => phone.deliver(++seq, [{ command_id: asked(), version: 1, ...ack }])];
    let sends = 0;
    const refusedLater = async (url, { method }) => method !== 'POST' ? Response.json({ messages: [], next_after: 0, has_more: false })
      : ++sends === 1 ? Response.json({ error: 'internal' }, { status: 503 }) : Response.json({ error: 'feature_off' }, { status: 403 });
    const { code, stdout } = await phone.run([...question, ...flags], { ...(name === 'refused_later' && { fetch: refusedLater }), sleep: async ms => {
      phone.advance(ms);
      if (phone.queries.length === polled) return;
      polled = phone.queries.length;
      if (name !== 'refused_later') await steps.shift()?.();
    } });
    outputs[name] = { code, stdout: stdout.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<id>').replace(/"confirm_number":"\d+"/g, '"confirm_number":"<number>"') };
  }
  return outputs;
}
