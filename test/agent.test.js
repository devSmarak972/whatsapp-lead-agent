const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { newSession, handleMessage, generateSlots, parsePick, ruleExtract, sanitize } = require('../simulator/agent');

const NOW = new Date('2026-12-01T06:00:00Z'); // Tue 1 Dec, 10:00 in Dubai
const rules = { extractor: null, now: NOW };

async function chat(session, lines, opts = rules) {
  const out = [];
  for (const l of lines) out.push((await handleMessage(session, l, opts)).replies.join('\n'));
  return out;
}

test('qualifies a lead step by step and offers slots', async () => {
  const s = newSession('+971501234567');
  const r = await chat(s, ['Hi', 'I want to rent', 'Dubai Marina', '120k', 'next month', 'Sara Ahmed']);
  assert.match(r[0], /buy or rent/);
  assert.match(r[1], /Which area/);
  assert.match(r[2], /yearly rent budget/);
  assert.match(r[3], /When do you want/);
  assert.match(r[4], /name/);
  assert.deepEqual(s.lead, { intent: 'rent', area: 'Dubai Marina', budget: 120000, timeline: 'next month', name: 'Sara Ahmed' });
  assert.equal(s.stage, 'offered');
  assert.equal(s.slots.length, 3);
  assert.match(r[5], /1\. Wed 2 Dec, 11:00/);
});

test('captures several fields from one message', async () => {
  const s = newSession();
  await chat(s, ['Hello, looking to buy in Downtown, budget AED 2.5 million, ASAP. My name is Omar']);
  assert.deepEqual(s.lead, { intent: 'buy', area: 'Downtown Dubai', budget: 2500000, timeline: 'ASAP', name: 'Omar' });
  assert.equal(s.stage, 'offered');
});

test('books the chosen slot and schedules a reminder the day before', async () => {
  const s = newSession('+971501234567');
  await chat(s, ['buy in JVC 1.2m in 3 months, my name is Li Wei']);
  const r = await chat(s, ['the second one']);
  assert.equal(s.stage, 'booked');
  assert.equal(s.booking.slot.label, 'Wed 2 Dec, 16:00');
  assert.equal(s.booking.reminderAt, '2026-12-01T12:00:00.000Z');
  assert.match(r[0], /Booked\. Li Wei/);
  assert.ok(s.events.some((e) => e.type === 'reminder'));
  assert.match((await chat(s, ['thanks']))[0], /You are booked/);
});

test('hands over when the customer asks for a person', async () => {
  const s = newSession();
  await chat(s, ['hi', 'rent']);
  const r = await chat(s, ['can I talk to a real person please']);
  assert.equal(s.stage, 'handover');
  assert.match(r[0], /passing you to one of our agents/);
  assert.equal(s.lead.intent, 'rent', 'captured fields are kept for the agent');
  assert.match((await chat(s, ['hello?']))[0], /agent has your details/);
});

test('hands over after two messages it cannot understand', async () => {
  const s = newSession();
  await chat(s, ['hi', 'blue']);
  assert.equal(s.stage, 'qualifying');
  await chat(s, ['banana']);
  assert.equal(s.stage, 'handover');
  assert.equal(s.handoverReason, 'could not understand the customer');
});

test('hands over when the customer wants a different viewing time', async () => {
  const s = newSession();
  await chat(s, ['rent marina 90k asap my name is Ana', 'none of these work']);
  assert.equal(s.stage, 'handover');
});

test('odd inputs do not crash or corrupt the lead', async () => {
  const s = newSession();
  for (const x of ['', '   ', null, undefined, 42, {}, '😀😀', 'x'.repeat(5000), 'مرحبا']) {
    const { replies } = await handleMessage(s, x, rules);
    assert.equal(typeof replies[0], 'string');
  }
  assert.deepEqual(s.lead, { intent: null, area: null, budget: null, timeline: null, name: null });
});

test('budget parsing ignores bedrooms and months', () => {
  const s = newSession();
  assert.equal(ruleExtract('2 bed in 3 months', s).budget, null);
  assert.equal(ruleExtract('around 85,000 a year', s).budget, 85000);
  s.asked = 'budget';
  assert.equal(ruleExtract('150000', s).budget, 150000);
  assert.equal(ruleExtract('I am looking', { ...s, asked: 'name' }).name, null);
});

test('slot picking accepts numbers, ordinals and weekdays', () => {
  const slots = generateSlots(NOW);
  assert.equal(parsePick('3', slots).id, 3);
  assert.equal(parsePick('first please', slots).id, 1);
  assert.equal(parsePick('thursday', slots).id, 3);
  assert.equal(parsePick('wednesday afternoon', slots).id, 2);
  assert.equal(parsePick('7', slots), null);
  assert.equal(parsePick('whenever', slots), null);
});

test('slots skip Sundays and busy times', () => {
  const sat = new Date('2026-12-04T20:00:00Z'); // Sat 5 Dec 00:00 Dubai
  const slots = generateSlots(sat, ['2026-12-07T07:00:00.000Z']);
  assert.deepEqual(slots.map((x) => x.label), ['Mon 7 Dec, 16:00', 'Tue 8 Dec, 11:00', 'Tue 8 Dec, 16:00']);
});

test('LLM path: uses model fields, hands over when unsure, falls back on errors', async () => {
  const s = newSession();
  await handleMessage(s, 'looking for a 1br near the water', { now: NOW, extractor: async () => ({ intent: 'rent', area: 'Dubai Marina', budget: 'nope' }) });
  assert.equal(s.lead.area, 'Dubai Marina');
  assert.equal(s.lead.budget, null);

  const down = newSession();
  await handleMessage(down, 'rent in JBR', { now: NOW, extractor: async () => { throw new Error('timeout'); } });
  assert.equal(down.lead.area, 'JBR');
  assert.ok(down.events.some((e) => e.type === 'llm_error'));

  const unsure = newSession();
  await handleMessage(unsure, 'what about the thing', { now: NOW, extractor: async () => ({ confident: false }) });
  assert.equal(unsure.stage, 'handover');
  assert.equal(unsure.handoverReason, 'model was unsure');
});

test('sanitize drops malformed model output', () => {
  assert.deepEqual(sanitize({ intent: 'steal', budget: -5, name: 42, wantsHuman: 'yes' }), { intent: null, area: null, budget: null, timeline: null, name: null, wantsHuman: false, confident: true });
});

test('n8n workflow is valid JSON and every connection points to a real node', () => {
  const wf = JSON.parse(fs.readFileSync(path.join(__dirname, '../n8n/lead-agent.workflow.json'), 'utf8'));
  const names = new Set(wf.nodes.map((n) => n.name));
  assert.equal(names.size, wf.nodes.length, 'node names are unique');
  for (const [from, conn] of Object.entries(wf.connections)) {
    assert.ok(names.has(from), `unknown source ${from}`);
    for (const branch of conn.main) for (const c of branch || []) assert.ok(names.has(c.node), `unknown target ${c.node}`);
  }
  assert.doesNotMatch(JSON.stringify(wf), /sk-[A-Za-z0-9]{20}/, 'no API keys');
});
