import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { b64uDecode } from '../../src/encoding.js';
import { questionCard } from '../../src/ask-pages.js';
import { cardCheck } from '../../src/home-cards.js';
import { MAX_CARD_BYTES } from '../../src/home-limits.generated.js';
import { cipherEntries, readHomeState, updateHomeState } from '../../src/home-state.js';
import { htmlTags, htmlText } from '../../src/html-tags.js';
import { createUuidV7Generator } from '../../src/ids.js';
import { commandReceiveHome } from '../support/command-phone.js';
import { openEnvelope } from '../support/envelope.js';
import { tempDir } from '../support/helpers.js';
import { identity, keys } from '../support/thin-transport.js';

const MINUTE = 60000;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const question = ['ask', 'Which one?', '--option', 'Bar', '--option', 'Panel'];
const capability = { actions: ['card', 'notification', 'question'], actions_seq: 1, card_documents: { formats: ['html'] } };

function fixture(t, reported = capability) {
  const phone = commandReceiveHome(t), { dir: folder, cleanup } = tempDir();
  t.after(cleanup);
  updateHomeState(phone.home, state => Object.assign(state.members[keys.dev1.member_id], structuredClone(reported)));
  let seq = 10;
  const open = async envelope => JSON.parse(Buffer.from((await openEnvelope({ envelope, hubId: identity.hub_id,
    self: { memberId: keys.dev1.member_id, privateKey: b64uDecode(keys.dev1.sk) }, senderKeyOf: () => b64uDecode(keys.agent.pk) }))).toString()).commands[0];
  const waits = () => cipherEntries(phone.home, 'outbox').flatMap(entry => entry.response_waits ?? []);
  return { ...phone, folder,
    file(name, content) { const path = join(folder, name); writeFileSync(path, content); return path; },
    sent: () => Promise.all(phone.posts.map(open)),
    asked: () => waits().find(wait => wait.action === undefined)?.command_id,
    cardSent: () => waits().find(wait => wait.action === 'card')?.command_id,
    ack: (command_id, fields) => phone.deliver(++seq, [{ command_id, version: 1, ...fields }]),
    acks: rows => phone.deliver(++seq, rows.map(row => ({ version: 1, ...row }))),
    answer: command_id => phone.deliverInner(++seq, { v: 1, type: 'question_answer', command_id, version: 1,
      answered_at: Date.parse('2026-11-05T12:00:00Z') / 1000, option: { index: 2, label: 'Panel' } }) };
}

const lines = text => text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const refusing = feature => async (url, { method, body }) => method !== 'POST' ? Response.json({ messages: [], next_after: 0, has_more: false })
  : JSON.parse(body).feature === feature ? Response.json({ error: 'feature_off' }, { status: 403 }) : Response.json({ seq: 2 }, { status: 201 });

test('a later phone with more formats and fields still counts as one that opens documents', async t => {
  const phone = fixture(t, {});
  const report = { formats: ['html', 'later'], max: 3 };
  await phone.deliverInner(5, { v: 1, type: 'sync', samples: [], more: false, actions: ['card'], card_documents: report });
  await phone.receive();
  const member = () => readHomeState(phone.home).members[keys.dev1.member_id];
  assert.deepEqual(member().card_documents, report);
  phone.advance(6 * MINUTE);
  await phone.deliverInner(6, { v: 1, type: 'sync', samples: [], more: false, actions: [], card_documents: report });
  await phone.receive();
  assert.equal(member().card_documents, undefined);
});

test('the pages of a question arrive whole: joined files, a picture inside, the buttons of the page', async t => {
  const phone = fixture(t);
  phone.file('bar.png', PNG);
  const text = phone.file('bar.md', '# Bar\n\n| Size | Price |\n|---|---|\n| 1 | 2 |\n\n![Bar](bar.png)\n\n- [Shop](https://example.org/a?b=1&c=2)\n\n[**Like** it](answer:1) [Other](page:panel)');
  const more = phone.file('more.html', '<p style="color:red">More</p>'), panel = phone.file('panel.html', '<p>Panel</p>');
  const { code } = await phone.run([...question, '--page', `bar=${text},${more}`, '--page', `panel=${panel}`]);
  assert.equal(code, 0);
  const [{ card }, asked] = await phone.sent();
  assert.deepEqual(card.links, [{ label: 'bar', document: 'bar' }, { label: 'panel', document: 'panel' }]);
  assert.deepEqual(card.answers, { question: asked.command_id, version: 1 });
  const [bar, other] = card.documents;
  assert.deepEqual([bar.id, bar.format], ['bar', 'html']);
  assert.ok(bar.text.includes('<syncky-button answer="1"><strong>Like</strong> it</syncky-button> <syncky-button page="panel">Other</syncky-button>'));
  assert.deepEqual(other, { id: 'panel', format: 'html', text: '<p>Panel</p>' });
  const tags = [...htmlTags(bar.text)], attribute = (name, key) => tags.find(tag => tag.name === name).attributes.find(row => row.name === key).value;
  assert.equal(attribute('img', 'src'), `data:image/png;base64,${PNG.toString('base64')}`);
  assert.equal(attribute('a', 'href'), 'https://example.org/a?b=1&c=2');
  for (const name of ['h1', 'table', 'li']) assert.ok(tags.some(tag => tag.name === name), name);
  assert.ok(bar.text.endsWith('<p style="color:red">More</p>'));
});

test('a card file of the agent keeps its blocks and gets the pages and the question', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>');
  const detail = [{ t: 'list', items: [{ text: 'Plan', document: 'plan' }] }];
  const card = phone.file('card.json', JSON.stringify({ id: 'mine', revision: 7, generated_at: '2026-01-01T00:00:00Z', title: 'Plan', summary: 'One', stale_after: 'PT1M', detail }));
  assert.equal((await phone.run([...question, '--expires-in', '2h', '--card', card, '--page', `plan=${page}`])).code, 0);
  const [sent, asked] = await phone.sent();
  assert.deepEqual(sent.card.detail, detail);
  assert.notEqual(sent.card.id, 'mine');
  assert.equal(sent.card.answers.question, asked.command_id);
  assert.equal(sent.card.stale_after, 'PT120M');
  assert.equal(sent.card.generated_at, '2026-11-05T12:00:00Z');
});

test('a mistake in the pages is refused and nothing leaves', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>'), pages = ['--page', `plan=${page}`];
  phone.file('note.txt', 'not a picture');
  phone.file('outside.png', PNG);
  mkdirSync(join(phone.folder, 'pages'));
  const card = link => phone.file('card.json', JSON.stringify({ title: 'Plan', summary: 'One', detail: [{ t: 'text', text: 'One' }], links: [{ label: 'Open', ...link }] }));
  const html = (name, content) => ['--page', `plan=${phone.file(name, content)}`];
  const cases = {
    'option the question does not have': () => html('answer.html', '<syncky-button answer="3">Take</syncky-button>'),
    'option of a Markdown button that is no number': () => html('answer.md', '[Take](answer:Bar)'),
    'button to a page that is missing': () => html('page.md', '[Next](page:next)'),
    'button with two targets': () => html('two.html', '<syncky-button answer="1" page="plan">Take</syncky-button>'),
    'button without a target': () => html('none.html', '<syncky-button>Take</syncky-button>'),
    'button to an address without https': () => html('http.html', '<syncky-button href="http://example.org">Shop</syncky-button>'),
    'page that only its own button opens': () => [...pages, '--page', `own=${phone.file('own.html', '<syncky-button page="own">Again</syncky-button>')}`, '--card', card({ document: 'plan' })],
    'button without its page': () => [...pages, '--card', card({ document: 'other' })],
    'button that the phone would drop': () => [...pages, '--card', card({ document: 'plan', url: 'https://example.org' })],
    'table larger than a card': () => html('table.md', `${'a|'.repeat(3000)}\n${'-|'.repeat(3000)}\n${'b|\n'.repeat(3000)}`),
    'two pages of one name': () => [...pages, ...pages],
    'file type': () => ['--page', `plan=${join(phone.folder, 'note.txt')}`],
    'missing file': () => ['--page', `plan=${join(phone.folder, 'none.html')}`],
    form: () => html('form.html', '<p>Hi</p><FORM action="https://example.org"><input></FORM>'),
    'form in Markdown': () => html('form.md', 'Hi\n\n<form><input></form>'),
    'style sheet': () => html('sheet.html', '<link rel="stylesheet" href="a.css">'),
    'picture on the web': () => html('web.html', '<img src="https://example.org/a.png">'),
    'picture outside the folder': () => html('up.html', 'x').concat('--page', `up=${phone.file(join('pages', 'up.html'), '<img src="../outside.png">')}`),
    'picture of another type': () => html('type.html', '<img src=note.txt>'),
  };
  for (const [name, args] of Object.entries(cases)) {
    const { code, stderr } = await phone.run([...question, ...args()]);
    assert.notEqual(code, 0, name);
    assert.ok(lines(stderr).at(-1).hint, name);
  }
  assert.equal(phone.posts.length, 0);
});

test('every tag that never works on the phone is refused with its file and its name', async t => {
  const phone = fixture(t);
  const tags = { script: '<script>1</script>', form: '<form></form>', input: '<input>', textarea: '<textarea></textarea>', select: '<select></select>', button: '<button>Go</button>',
    iframe: '<iframe></iframe>', object: '<object></object>', embed: '<embed>', video: '<video></video>', audio: '<audio></audio>', base: '<base href="https://example.org">',
    link: '<link rel="stylesheet" href="a.css">', meta: '<meta http-equiv="refresh" content="1">' };
  for (const [tag, html] of Object.entries(tags)) for (const type of ['html', 'md']) {
    const { code, stderr } = await phone.run([...question, '--page', `plan=${phone.file(`page.${type}`, `<p>Plan</p>\n\n${html}`)}`]);
    assert.notEqual(code, 0, tag);
    const { hint } = lines(stderr).at(-1);
    assert.ok(hint.includes(`page.${type}`) && hint.includes(`<${tag}>`), tag);
  }
  assert.equal(phone.posts.length, 0);
});

test('a JPEG picture is taken by its content', async t => {
  const phone = fixture(t), jpeg = Buffer.from('ffd8ffe000104a464946', 'hex');
  phone.file('photo.jpg', jpeg);
  assert.equal((await phone.run([...question, '--page', `plan=${phone.file('plan.html', '<img src="photo.jpg" alt="Photo">')}`])).code, 0);
  const [{ card }] = await phone.sent();
  assert.ok(card.documents[0].text.includes(`data:image/jpeg;base64,${jpeg.toString('base64')}`));
});

test('an unfinished tag with many attributes is plain text', async t => {
  const phone = fixture(t), page = phone.file('tag.md', `<a${'/c=d'.repeat(200)} = >`);
  assert.equal((await phone.run([...question, '--page', `tag=${page}`])).code, 0);
  const [{ card }] = await phone.sent();
  assert.deepEqual([...htmlTags(card.documents[0].text)].map(tag => tag.name), ['p', 'p']);
});

test('tags inside a code block or a comment do not refuse a page', async t => {
  const phone = fixture(t), page = phone.file('code.md', '\x60\x60\x60\n<form><input>\n\x60\x60\x60\n\n<!-- <script> -->');
  assert.equal((await phone.run([...question, '--page', `code=${page}`])).code, 0);
  assert.equal(phone.posts.length, 2);
});

test('a card that is too large names its heavy page and sends nothing', async t => {
  const phone = fixture(t), light = phone.file('light.html', '<p>Light</p>'), heavy = phone.file('heavy.html', 'x'.repeat(MAX_CARD_BYTES));
  const { code, stderr } = await phone.run([...question, '--page', `light=${light}`, '--page', `heavy=${heavy}`]);
  assert.notEqual(code, 0);
  const { hint, detail } = lines(stderr).at(-1);
  assert.equal(detail, 'too_large');
  assert.ok(hint.indexOf('heavy') > 0 && hint.indexOf('heavy') < hint.indexOf('light'));
  assert.equal(phone.posts.length, 0);
});

for (const [reason, reported] of [['cards_off', { ...capability, actions: ['notification', 'question'], card_documents: undefined }], ['documents_unsupported', { ...capability, card_documents: undefined }]]) {
  test(`without pages on the phone the question goes alone and says so: ${reason}`, async t => {
    const phone = fixture(t, JSON.parse(JSON.stringify(reported)));
    const page = phone.file('plan.md', '# Plan\n\nOne **bold**\tword \u{1F600}'.replace('\t', '&#9;') + '\n\n' + 'long '.repeat(2000));
    const stop = new AbortController();
    const { stderr } = await phone.run([...question, '--page', `plan=${page}`, '--wait', '--json'], { signal: stop.signal, sleep: async () => stop.abort() });
    const [only, ...rest] = await phone.sent();
    assert.equal(rest.length, 0);
    assert.equal(only.type, 'question');
    assert.doesNotMatch(only.body, /[<>#*\t]/);
    assert.ok(Buffer.byteLength(only.body) > 4000);
    assert.ok(Buffer.byteLength(only.body) <= 4096);
    assert.deepEqual(lines(stderr).find(line => line.command_id).pages, { state: 'not_sent', reason });
  });
}

test('without pages on the phone the question keeps its own body', async t => {
  const phone = fixture(t, { actions: ['notification', 'question'], actions_seq: 1 }), page = phone.file('plan.html', '<p>Page</p>');
  assert.equal((await phone.run([...question, '--body', 'Mine', '--page', `plan=${page}`])).code, 0);
  const [only, ...rest] = await phone.sent();
  assert.deepEqual([only.type, only.body, rest.length], ['question', 'Mine', 0]);
});

test('without pages on the phone the question takes the text of pages that stand in the card file', async t => {
  const phone = fixture(t, { actions: ['card', 'notification', 'question'], actions_seq: 1 });
  const card = phone.file('card.json', JSON.stringify({ title: 'Plan', summary: 'One', links: [{ label: 'Open', document: 'plan' }],
    documents: [{ id: 'plan', format: 'html', text: '<p>Rooms</p>' }] }));
  assert.equal((await phone.run([...question, '--card', card])).code, 0);
  const [only, ...rest] = await phone.sent();
  assert.deepEqual([only.type, only.body, rest.length], ['question', 'Rooms', 0]);
});

test('the question is not queued before the relay has the card', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>'), features = [];
  let tries = 0;
  const { code } = await phone.run([...question, '--page', `plan=${page}`], { sleep: async ms => phone.advance(Math.max(ms, 1000)), fetch: async (url, { method, body }) => {
    if (method !== 'POST') return Response.json({ messages: [], next_after: 0, has_more: false });
    features.push(JSON.parse(body).feature);
    if (features.at(-1) === 'card') assert.equal(phone.asked(), undefined);
    return ++tries < 3 ? Response.json({ error: 'internal' }, { status: 503 }) : Response.json({ seq: tries }, { status: 201 });
  } });
  assert.equal(code, 0);
  assert.equal(features.at(-1), 'notification');
  assert.equal(features.filter(feature => feature === 'notification').length, 1);
});

test('a card the relay refuses or never takes stops the question with an error', async t => {
  for (const fetch of [refusing('card'), async (url, { method }) => method === 'POST' ? Response.json({ error: 'internal' }, { status: 503 }) : Response.json({ messages: [], next_after: 0, has_more: false })]) {
    const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>');
    const { code, stdout } = await phone.run([...question, '--page', `plan=${page}`, '--wait'], { fetch, sleep: async ms => phone.advance(Math.max(ms, 1000)) });
    assert.notEqual(code, 0);
    assert.equal(stdout, '');
    assert.equal(phone.asked(), undefined);
  }
});

test('no removal follows a card that the relay refused, because it could reach the card of another question', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>'), features = [];
  const { code } = await phone.run([...question, '--page', `plan=${page}`], { fetch: async (url, { method, body }) => {
    if (method !== 'POST') return Response.json({ messages: [], next_after: 0, has_more: false });
    features.push(JSON.parse(body).feature);
    return features.length === 1 ? Response.json({ error: 'message_too_large' }, { status: 413 }) : Response.json({ seq: 2 }, { status: 201 });
  } });
  assert.notEqual(code, 0);
  assert.deepEqual(features, ['card']);
});

test('a question the relay refuses takes its card back', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>'), bodies = [], refuse = refusing('notification');
  const { code } = await phone.run([...question, '--page', `plan=${page}`], { fetch: async (url, options) => {
    if (options.method === 'POST') bodies.push(JSON.parse(options.body).feature);
    return refuse(url, options);
  } });
  assert.notEqual(code, 0);
  assert.deepEqual(bodies, ['card', 'notification', 'card']);
});

test('a card the phone refuses is told once and the wait goes on; its removal, which could reach the card of another question, is not sent', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>');
  let polled = 0;
  const steps = [() => phone.ack(phone.cardSent(), { status: 'rejected', reason: 'invalid', detail: 'too_many_cards' }), () => {},
    () => phone.answer(phone.asked()), () => phone.ack(phone.asked(), { status: 'applied' })];
  const { code, stdout, stderr } = await phone.run([...question, '--page', `plan=${page}`, '--wait', '--json'],
    { sleep: async ms => {
      phone.advance(Math.max(ms, MINUTE));
      if (phone.queries.length === polled) return;
      polled = phone.queries.length;
      await steps.shift()?.();
    } });
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).answer.option.index, 2);
  assert.equal(lines(stderr).filter(line => line.note?.includes('too_many_cards')).length, 1);
  assert.equal(lines(stderr).find(line => line.command_id).pages.state, 'sent');
  assert.equal(phone.posts.length, 2);
});

test('--result sends no removal for a card that the phone refused, also long after that', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>');
  assert.equal((await phone.run([...question, '--page', `plan=${page}`])).code, 0);
  const id = phone.asked();
  phone.advance(MINUTE);
  await phone.ack(phone.cardSent(), { status: 'rejected', reason: 'invalid', detail: 'too_many_cards' });
  assert.equal((await phone.run(['receive', '--once'])).code, 0);
  phone.advance(60 * MINUTE);
  await phone.answer(id);
  assert.equal(JSON.parse((await phone.run(['ask', '--result', id, '--json'])).stdout).state, 'answered');
  assert.equal(phone.posts.length, 2);
});

test('an answer is found after the phone has left, and nothing is sent to it', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>');
  assert.equal((await phone.run([...question, '--page', `plan=${page}`])).code, 0);
  const id = phone.asked();
  phone.advance(MINUTE);
  await phone.answer(id);
  assert.equal((await phone.run(['receive', '--once'])).code, 0);
  updateHomeState(phone.home, state => { state.members[keys.dev1.member_id].state = 'revoked'; });
  for (const to of [[], ['--to', keys.dev1.member_id]]) {
    const { state, answer } = JSON.parse((await phone.run(['ask', '--result', id, ...to, '--json'])).stdout);
    assert.deepEqual([state, answer.option.index], ['answered', 2]);
  }
  assert.equal(phone.posts.length, 2);
});

test('a failed question is still known after many later requests, and its card is removed', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>'), cards = [];
  let failing = true;
  const fetch = async (url, { method, body }) => {
    if (method !== 'POST') return Response.json({ messages: [], next_after: 0, has_more: false });
    const { feature } = JSON.parse(body);
    if (feature === 'card') cards.push(feature);
    return failing && feature === 'notification' ? Response.json({ error: 'internal' }, { status: 503 }) : Response.json({ seq: 2 }, { status: 201 });
  };
  assert.equal((await phone.run([...question, '--page', `plan=${page}`], { fetch })).code, 0);
  const entry = cipherEntries(phone.home, 'outbox').find(({ question }) => question), id = entry.response_waits[0].command_id;
  phone.advance(10 * MINUTE);
  const refuse = async (url, options) => options.method === 'POST' ? Response.json({ error: 'feature_off' }, { status: 403 }) : fetch(url, options);
  assert.equal((await phone.run(['receive', '--once'], { fetch: refuse })).code, 0);
  failing = false;
  for (let i = 0; i < 101; i++) {
    await phone.sendInner({ type: 'commands', commands: [{ command_id: `note-${i}`, version: 1, op: 'action', type: 'notification', title: 'Done' }] });
  }
  assert.equal(JSON.parse((await phone.run(['ask', '--result', id, '--json'], { fetch })).stdout).state, 'failed');
  assert.equal(cards.length, 2);
});

test('a question refused at a later try takes its card back, with and without --wait', async t => {
  for (const wait of [true, false]) {
    const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>'), cards = [];
    let tries = 0;
    const fetch = async (url, { method, body }) => {
      if (method !== 'POST') return Response.json({ messages: [], next_after: 0, has_more: false });
      const { feature } = JSON.parse(body);
      if (feature === 'card') cards.push(feature);
      if (feature !== 'notification') return Response.json({ seq: 2 }, { status: 201 });
      return ++tries === 1 ? Response.json({ error: 'internal' }, { status: 503 }) : Response.json({ error: 'feature_off' }, { status: 403 });
    };
    const options = { fetch, sleep: async ms => { phone.advance(Math.max(ms, MINUTE)); assert.ok(tries < 5); } };
    const first = await phone.run([...question, '--page', `plan=${page}`, ...(wait ? ['--wait'] : [])], options);
    if (wait) assert.notEqual(first.code, 0);
    else {
      const id = cipherEntries(phone.home, 'outbox').find(entry => entry.question).response_waits[0].command_id;
      phone.advance(10 * MINUTE);
      assert.equal((await phone.run(['receive', '--once'], options)).code, 0);
      assert.equal(JSON.parse((await phone.run(['ask', '--result', id, '--json'], options)).stdout).state, 'failed');
    }
    assert.equal(cards.length, 2);
  }
});

test('a card refused together with the answer is still told', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>');
  let polled = 0;
  const steps = [() => phone.answer(phone.asked()), () => phone.acks([{ command_id: phone.cardSent(), status: 'rejected', reason: 'invalid', detail: 'too_many_cards' },
    { command_id: phone.asked(), status: 'applied' }])];
  const { code, stderr } = await phone.run([...question, '--page', `plan=${page}`, '--wait', '--json'], { sleep: async ms => {
    phone.advance(Math.max(ms, MINUTE));
    if (phone.queries.length === polled) return;
    polled = phone.queries.length;
    await steps.shift()?.();
  } });
  assert.equal(code, 0);
  assert.equal(lines(stderr).filter(line => line.note?.includes('too_many_cards')).length, 1);
});

test('--result of a question without pages removes no card, which could belong to another question', async t => {
  const phone = fixture(t);
  assert.equal((await phone.run(question)).code, 0);
  const id = phone.asked();
  phone.advance(MINUTE);
  await phone.answer(id);
  assert.equal(JSON.parse((await phone.run(['ask', '--result', id, '--json'])).stdout).state, 'answered');
  assert.equal(phone.posts.length, 1);
});

test('--result removes the card of an answered question and finds the answer again after that', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>');
  assert.equal((await phone.run([...question, '--page', `plan=${page}`])).code, 0);
  const id = phone.asked();
  assert.equal(JSON.parse((await phone.run(['ask', '--result', id, '--json'])).stdout).state, 'waiting');
  assert.equal(phone.posts.length, 2);
  phone.advance(MINUTE);
  await phone.answer(id);
  for (let i = 0; i < 2; i++) assert.equal(JSON.parse((await phone.run(['ask', '--result', id, '--json'])).stdout).state, 'answered');
  const [{ card }, , { remove }] = await phone.sent();
  assert.deepEqual(remove, { id: card.id, revision: card.revision + 1 });
});

test('the answer comes without a warning when cards were turned off before the removal', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>');
  assert.equal((await phone.run([...question, '--page', `plan=${page}`])).code, 0);
  const id = phone.asked();
  phone.advance(MINUTE);
  await phone.answer(id);
  assert.equal((await phone.run(['receive', '--once'])).code, 0);
  const { stdout, stderr } = await phone.run(['ask', '--result', id, '--json'], { fetch: refusing('card') });
  assert.equal(JSON.parse(stdout).state, 'answered');
  assert.ok(lines(stderr).every(line => line.note === undefined));
});

test('a removal that the phone refuses as too old is no warning and does not hide the answer', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>');
  assert.equal((await phone.run([...question, '--page', `plan=${page}`])).code, 0);
  const id = phone.asked();
  phone.advance(MINUTE);
  await phone.answer(id);
  assert.equal((await phone.run(['ask', '--result', id, '--json'])).code, 0);
  const removal = (await phone.sent()).at(-1);
  assert.ok(removal.remove);
  phone.advance(10 * MINUTE);
  await phone.ack(removal.command_id, { status: 'rejected', reason: 'invalid', detail: 'stale_revision' });
  assert.equal((await phone.run(['receive', '--once'])).code, 0);
  assert.equal(JSON.parse((await phone.run(['card', 'result', removal.command_id, '--json'])).stdout).detail, 'stale_revision');
  const { code, stdout, stderr } = await phone.run(['ask', '--result', id, '--json']);
  assert.deepEqual([code, JSON.parse(stdout).state], [0, 'answered']);
  assert.ok(lines(stderr).every(line => line.note === undefined));
});

test('the removal of an older question does not reach the card of a newer one', () => {
  const id = createUuidV7Generator(), at = Date.parse('2026-11-05T12:00:00Z');
  const cards = Array.from({ length: 200 }, (_, index) => questionCard(id({ now: () => at + index * 2000 })));
  assert.ok(new Set(cards.map(card => card.id)).size <= 16);
  cards.forEach((card, index) => index && assert.ok(cards[index - 1].revision + 1 < card.revision));
});

test('card set gives pages to a phone that opens them and leaves them out for an older one', async t => {
  const body = { schema: 1, id: 'plan', revision: 1, generated_at: '2026-11-05T12:00:00Z', title: 'Plan', summary: 'One',
    detail: [{ t: 'list', items: [{ text: 'Row', document: 'plan' }] }], links: [{ label: 'Open', document: 'plan' }, { label: 'Site', url: 'https://example.org' }] };
  for (const opens of [true, false]) {
    const phone = fixture(t, opens ? capability : { actions: ['card'], actions_seq: 1 });
    const page = phone.file('plan.html', '<p>Plan</p>'), card = phone.file('card.json', JSON.stringify(body));
    const { code, stderr } = await phone.run(['card', 'set', '--json', card, '--page', `plan=${page}`]);
    assert.equal(code, 0);
    const [sent] = await phone.sent();
    assert.equal(stderr.includes('documents_unsupported'), !opens);
    if (opens) assert.deepEqual(sent.card, { ...body, documents: [{ id: 'plan', format: 'html', text: '<p>Plan</p>' }] });
    else assert.deepEqual(sent.card, { ...body, detail: [{ t: 'list', items: [{ text: 'Row' }] }], links: [body.links[1]] });
  }
});

const report = { schema: 1, id: 'report', revision: 1, generated_at: '2026-11-05T12:00:00Z', title: 'Report', summary: 'One',
  detail: [{ t: 'text', text: 'One' }], links: [{ label: 'Open', document: 'report' }] };

test('a card without a question opens a page, and that page opens the next one', async t => {
  const phone = fixture(t);
  const first = phone.file('report.md', '# Report\n\n[Details](page:details)\n\n<syncky-button href="https://example.org/shop">Shop</syncky-button>');
  const details = phone.file('details.html', '<p>Details</p>'), card = phone.file('card.json', JSON.stringify(report));
  const { code, stderr } = await phone.run(['card', 'set', '--json', card, '--page', `report=${first}`, '--page', `details=${details}`]);
  assert.equal(code, 0);
  const [sent, ...rest] = await phone.sent();
  assert.equal(rest.length, 0);
  assert.deepEqual(sent.card.documents.map(({ id }) => id), ['report', 'details']);
  assert.ok(sent.card.documents[0].text.includes('<syncky-button page="details">Details</syncky-button>'));
  const bytes = Buffer.byteLength(JSON.stringify(sent.card));
  assert.deepEqual(stderr.match(/\d+/g).map(Number), [bytes, 131072, 131072 - bytes]);
});

test('card set refuses pages that cannot work, names the heavy one, and sends nothing', async t => {
  const phone = fixture(t), card = phone.file('card.json', JSON.stringify(report));
  const small = phone.file('small.html', '<syncky-button page="heavy">Next</syncky-button>'), heavy = phone.file('heavy.html', 'x'.repeat(MAX_CARD_BYTES));
  const run = (...pages) => phone.run(['card', 'set', '--json', card, ...pages.flatMap(page => ['--page', page])]);
  const large = await run(`report=${small}`, `heavy=${heavy}`);
  assert.notEqual(large.code, 0);
  const { hint, detail } = lines(large.stderr).at(-1);
  assert.equal(detail, 'too_large');
  assert.ok(hint.indexOf('heavy') > 0 && hint.indexOf('heavy') < hint.indexOf('report '));
  for (const pages of [[`report=${small}`], [`other=${heavy}`], [`report=${phone.file('answer.html', '<syncky-button answer="1">Take</syncky-button>')}`]]) {
    assert.notEqual((await run(...pages)).code, 0);
  }
  assert.equal(phone.posts.length, 0);
});

test('card set checks and measures pages that stand in the card file', async t => {
  const phone = fixture(t), documents = text => [{ id: 'report', format: 'html', text }];
  const run = text => phone.run(['card', 'set', '--json', phone.file('card.json', JSON.stringify({ ...report, documents: documents(text) }))]);
  for (const target of ['page="next"', 'press="lamp"', 'answer="1"']) assert.notEqual((await run(`<syncky-button ${target}>Go</syncky-button>`)).code, 0, target);
  assert.equal(phone.posts.length, 0);
  const { code, stderr } = await run('<p>One</p>');
  assert.equal(code, 0);
  const [{ card }] = await phone.sent(), bytes = Buffer.byteLength(JSON.stringify(card));
  assert.deepEqual(card, { ...report, documents: documents('<p>One</p>') });
  assert.deepEqual(stderr.match(/\d+/g).map(Number), [bytes, 131072, 131072 - bytes]);
});

test('a link with a letter or a space outside its host is sent in a form that the phone opens', async t => {
  const phone = fixture(t), wiki = 'https://example.org/wiki/%C3%96sterreich', path = `${wiki}?q=a%20b#%C3%BC`;
  const pages = [
    ['a.html', '<a class="x" href="https://example.org/wiki/Österreich?q=a b#ü">Go</a>', `<a class="x" href="${path}">Go</a>`],
    ['b.html', "<a href='https://example.org/wiki/&#214;sterreich?q=a&#x20;b&amp;c=%20'>Go</a>", `<a href='${wiki}?q=a%20b&amp;c=%20'>Go</a>`],
    ['c.html', '<a href=https://example.org/wiki/Österreich>Go</a>', `<a href=${wiki}>Go</a>`],
    ['d.html', '<syncky-button href=" https://example.org/wiki/Österreich ">Go</syncky-button>', `<syncky-button href="${wiki}">Go</syncky-button>`],
    ['e.md', '[Go](https://example.org/wiki/Österreich)', `<p><a href="${wiki}">Go</a></p>`],
    ['f.html', '<a href="https://bücher.example/ü">Go</a>', '<a href="https://bücher.example/%C3%BC">Go</a>'],
    ['g.html', '<p title="ü">ü <a href="https://example.org/?a=1&b=2">Go</a></p>', '<p title="ü">ü <a href="https://example.org/?a=1&b=2">Go</a></p>'],
  ];
  for (const [name, content, expected] of pages) {
    assert.equal((await phone.run([...question, '--page', `plan=${phone.file(name, content)}`])).code, 0, name);
    const { card } = (await phone.sent()).at(-2);
    assert.equal(card.documents[0].text.trim(), expected, name);
  }
});

test('a link that cannot be put into that form is refused by name', async t => {
  const phone = fixture(t), link = 'https://example.org/&Ouml;';
  const { code, stderr } = await phone.run([...question, '--page', `plan=${phone.file('plan.html', `<a href="${link}">Go</a>`)}`]);
  assert.notEqual(code, 0);
  assert.ok(['plan.html', link].every(part => lines(stderr).at(-1).hint.includes(part)));
  assert.equal(phone.posts.length, 0);
});

test('a page of the card file that no button opens stops the command', async t => {
  const phone = fixture(t), page = id => ({ id, format: 'html', text: '<p>One</p>' });
  const lone = { ...report, documents: [page('report'), page('extra')] };
  const dropped = { ...report, documents: [page('report')], links: [{ label: 'Open', document: 'report', url: 'https://example.org' }] };
  for (const card of [lone, dropped]) {
    const { code, stderr } = await phone.run(['card', 'set', '--json', phone.file('card.json', JSON.stringify(card))]);
    assert.notEqual(code, 0);
    assert.ok(lines(stderr).at(-1).hint.includes(card.documents.at(-1).id));
  }
  assert.notEqual((await phone.run([...question, '--card', phone.file('card.json', JSON.stringify(lone))])).code, 0);
  assert.equal(phone.posts.length, 0);
});

test('a title in a drawing hides nothing that follows it', async t => {
  const phone = fixture(t);
  for (const drawing of ['<svg><title/></svg>', '<svg><title>Sun</title></svg>', '<svg><style/></svg>', '<svg><desc><p>Sun</p></desc><title/></svg>']) {
    const { code, stderr } = await phone.run([...question, '--page', `plan=${phone.file('plan.html', `${drawing}<form></form>`)}`]);
    assert.notEqual(code, 0, drawing);
    assert.ok(lines(stderr).at(-1).hint.includes('<form>'), drawing);
  }
  assert.deepEqual([...htmlTags('<svg><title>Sun</title></svg><title><b></title>')].map(tag => tag.name), ['svg', 'title', 'title', 'svg', 'title', 'title']);
  assert.equal(htmlText('<svg><title/></svg><p>Plan</p>'), 'Plan');
});

test('a wrong button names the file it stands in', async t => {
  const phone = fixture(t);
  for (const [name, content] of [['two.md', '<syncky-button answer="1" page="plan">Take</syncky-button>'], ['number.md', '[Take](answer:0)'], ['option.md', '[Take](answer:9)'], ['page.md', '[Next](page:next)'], ['press.md', '[Lamp](press:lamp)']]) {
    const { code, stderr } = await phone.run([...question, '--page', `plan=${phone.file(name, content)}`]);
    assert.notEqual(code, 0);
    assert.ok(lines(stderr).at(-1).hint.includes(name), name);
  }
});

test('a button of a page can press a button block of the card and keeps its own style', async t => {
  const phone = fixture(t, { ...capability, card_live: { state: 'on' } });
  const row = { t: 'row', items: [{ t: 'button', id: 'lamp', label: 'Lamp' }, { t: 'button', id: 'fan', label: 'Fan' }] };
  const card = phone.file('card.json', JSON.stringify({ ...report, detail: [row] }));
  const run = content => phone.run(['card', 'set', '--json', card, '--page', `report=${phone.file('report.md', content)}`]);
  assert.notEqual((await run('[Door](press:door)')).code, 0);
  assert.equal(phone.posts.length, 0);
  assert.equal((await run('[Lamp](press:lamp) <syncky-button press="fan" class="big" style="color:red">Fan</syncky-button>')).code, 0);
  const [{ card: { documents: [{ text }] } }] = await phone.sent();
  assert.ok(text.includes('<syncky-button press="lamp">Lamp</syncky-button> <syncky-button press="fan" class="big" style="color:red">Fan</syncky-button>'));
});

test('a card with a page is replaced by a newer one and can be removed', async t => {
  const phone = fixture(t);
  for (const revision of [1, 2]) {
    const card = phone.file('card.json', JSON.stringify({ ...report, revision })), page = phone.file('report.html', `<p>${revision}</p>`);
    assert.equal((await phone.run(['card', 'set', '--json', card, '--page', `report=${page}`])).code, 0);
    phone.advance(MINUTE);
  }
  assert.equal((await phone.run(['card', 'remove', 'report', '--revision', '3'])).code, 0);
  const [, second, removal] = await phone.sent();
  assert.deepEqual([second.card.revision, second.card.documents[0].text], [2, '<p>2</p>']);
  assert.deepEqual(removal.remove, { id: 'report', revision: 3 });
});

test('a card file with one field twice is refused with its page', async t => {
  const phone = fixture(t), page = phone.file('plan.html', '<p>Plan</p>'), { schema, id, revision, generated_at, ...content } = report;
  const twice = value => phone.file('card.json', JSON.stringify(value).replace('{', '{"title":"Plan",'));
  assert.notEqual((await phone.run(['card', 'set', '--json', twice(report), '--page', `report=${page}`])).code, 0);
  assert.notEqual((await phone.run([...question, '--card', twice(content), '--page', `report=${page}`])).code, 0);
  assert.equal(phone.posts.length, 0);
});

test('the size of the card is told with the ID of the question', async t => {
  const phone = fixture(t, { ...capability, card_limits: { card_bytes: MAX_CARD_BYTES, map_places: 20, trims: true, without_quick_connection: [] } }), page = phone.file('plan.html', '<p>Plan</p>');
  const stop = new AbortController();
  const { stderr } = await phone.run([...question, '--page', `plan=${page}`, '--wait', '--json'], { signal: stop.signal, sleep: async () => stop.abort() });
  const [{ card }] = await phone.sent(), bytes = Buffer.byteLength(JSON.stringify(card));
  assert.deepEqual(lines(stderr).find(line => line.command_id).pages, { state: 'sent', card_bytes: bytes, card_bytes_limit: MAX_CARD_BYTES, card_bytes_left: MAX_CARD_BYTES - bytes });
});

test('the local check refuses what the phone refuses and warns about buttons it leaves out', () => {
  const card = (documents, links = [{ label: 'Open', document: 'plan' }]) => cardCheck({ schema: 1, id: 'plan', revision: 1, generated_at: '2026-11-05T12:00:00Z',
    title: 'Plan', summary: 'One', detail: [{ t: 'text', text: 'One' }], links, documents });
  const plan = { id: 'plan', format: 'html', text: 'One\ttwo\r\nthree' };
  assert.deepEqual([card([plan]).problem, card([plan]).warnings], [undefined, []]);
  for (const refused of [{}, [7], [{ ...plan, id: 'Plan A' }], [plan, plan], [{ ...plan, text: '' }], [{ ...plan, text: 'a\x00' }], [{ ...plan, text: 'a\u{d800}' }]]) {
    assert.equal(card(refused).problem, 'card_invalid', JSON.stringify(refused));
  }
  for (const [documents, links] of [[[{ ...plan, format: 'later' }]], [[{ id: 'plan', format: 'html' }]], [[plan], [{ label: 'Open', document: 'other' }]],
    [[plan], [{ label: 'Open', document: 'plan', url: 'https://example.org' }]]]) {
    const { problem, warnings } = card(documents, links);
    assert.deepEqual([problem, warnings.length], [undefined, 1], JSON.stringify(documents));
  }
});
