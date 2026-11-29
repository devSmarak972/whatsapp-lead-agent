// Conversation logic for the Harbor & Key lead agent.
// One module, used by the simulator server and the tests.
// Understanding: an OpenAI-compatible model when OPENAI_API_KEY is set, else rules.
// Replies, slot offers and bookings are always decided by this code, so tone and flow stay the same in both modes.

const FIELDS = ['intent', 'area', 'budget', 'timeline', 'name'];

const QUESTIONS = {
  intent: () => 'Are you looking to buy or rent?',
  area: () => 'Which area of Dubai? For example Dubai Marina, Downtown, JVC or Business Bay.',
  budget: (lead) => (lead.intent === 'rent' ? 'What is your yearly rent budget in AED?' : 'What is your budget in AED?'),
  timeline: () => 'When do you want to move in? For example ASAP, next month or in 3 months.',
  name: () => 'Last one. What name should I put the viewing under?',
};

// Order matters: longer names before the shorter names they contain.
const AREAS = [
  [/jumeirah village circle|\bjvc\b/i, 'JVC'],
  [/jumeirah beach residence|\bjbr\b/i, 'JBR'],
  [/\bpalm\b/i, 'Palm Jumeirah'],
  [/\bmarina\b/i, 'Dubai Marina'],
  [/\bdowntown\b/i, 'Downtown Dubai'],
  [/business bay/i, 'Business Bay'],
  [/dubai hills|\bhills\b/i, 'Dubai Hills'],
  [/arabian ranches|\branches\b/i, 'Arabian Ranches'],
  [/\bjlt\b|jumeirah lake/i, 'JLT'],
  [/\bjumeirah\b/i, 'Jumeirah'],
];

const HANDOVER_RE = /\b(human|real person|person|agent|someone|speak|talk to|call me|phone me|manager|complain|useless)\b/i;
const NAME_STOPWORDS = new Set(['looking', 'interested', 'searching', 'planning', 'ready', 'not', 'just', 'a', 'an', 'the', 'here', 'fine', 'good', 'ok', 'okay', 'yes', 'no', 'hi', 'hello', 'hey', 'buy', 'rent', 'thanks', 'thank']);
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DUBAI_OFFSET_H = 4; // UTC+4, no daylight saving

function newSession(phone = '+971500000000') {
  return {
    phone,
    lead: { intent: null, area: null, budget: null, timeline: null, name: null },
    stage: 'qualifying', // qualifying | offered | booked | handover
    asked: null,
    turns: 0,
    misses: 0,
    slots: [],
    booking: null,
    handoverReason: null,
    events: [],
    updatedAt: null,
  };
}

// ---------- rule-based extraction ----------

function parseIntent(t) {
  if (/\b(rent|renting|lease|leasing|tenant)\b/i.test(t)) return 'rent';
  if (/\b(buy|buying|purchase|own|invest|investment)\b/i.test(t)) return 'buy';
  return null;
}

function parseArea(t) {
  for (const [re, name] of AREAS) if (re.test(t)) return name;
  return null;
}

function parseBudget(t, asked) {
  const clean = t.replace(/(\d),(\d)/g, '$1$2');
  const re = /(\d+(?:\.\d+)?)\s*(k|m|mn|million|thousand)?(?![\w])(?!\s*(?:bed|br|week|month|day|year|pm|am|st|nd|rd|th|:))/gi;
  const hasCurrency = /\b(aed|dhs?|dirhams?)\b/i.test(clean);
  for (const m of clean.matchAll(re)) {
    const unit = (m[2] || '').toLowerCase();
    let v = parseFloat(m[1]);
    if (unit === 'k' || unit === 'thousand') v *= 1e3;
    if (unit === 'm' || unit === 'mn' || unit === 'million') v *= 1e6;
    if ((unit || hasCurrency || v >= 10000 || asked === 'budget') && v >= 1000) return Math.round(v);
  }
  return null;
}

function parseTimeline(t) {
  if (/\b(asap|urgent|urgently|immediately|right away|now)\b/i.test(t)) return 'ASAP';
  let m = t.match(/\b(this|next)\s+(week|month|year)\b/i);
  if (m) return `${m[1].toLowerCase()} ${m[2].toLowerCase()}`;
  m = t.match(/\b(\d+|a|one|two|three|four|six|few|couple of)\s*(weeks?|months?)\b/i);
  if (m) return `in ${m[1].toLowerCase()} ${m[2].toLowerCase()}`;
  if (/\b(just looking|browsing|not sure|no rush|flexible)\b/i.test(t)) return 'flexible';
  return null;
}

function titleCase(s) {
  return s.toLowerCase().replace(/(^|[\s'-])\p{L}/gu, (c) => c.toUpperCase());
}

function parseName(t, asked) {
  let m = t.match(/\b(?:my name is|my name's|name is|this is)\s+(\p{L}[\p{L}'-]*(?:\s+\p{L}[\p{L}'-]*)?)/iu);
  if (!m && asked === 'name') m = t.match(/\b(?:i am|i'm|im)\s+(\p{L}[\p{L}'-]*(?:\s+\p{L}[\p{L}'-]*)?)/iu);
  if (!m && asked === 'name' && /^\p{L}[\p{L}'-]*(\s+\p{L}[\p{L}'-]*){0,2}[.!]?$/u.test(t.trim())) m = [null, t.trim().replace(/[.!]$/, '')];
  if (!m) return null;
  const words = m[1].split(/\s+/).filter((w) => !NAME_STOPWORDS.has(w.toLowerCase()));
  if (!words.length || NAME_STOPWORDS.has(m[1].split(/\s+/)[0].toLowerCase())) return null;
  return titleCase(words.slice(0, 2).join(' '));
}

function ruleExtract(text, session) {
  const a = session.asked;
  return {
    intent: parseIntent(text),
    area: parseArea(text),
    budget: parseBudget(text, a),
    timeline: parseTimeline(text),
    name: parseName(text, a),
    wantsHuman: HANDOVER_RE.test(text),
    confident: true,
  };
}

// ---------- LLM extraction (OpenAI-compatible) ----------

const SYSTEM_PROMPT = `You qualify property leads for Harbor & Key Properties, a real estate agency in Dubai.
Read the customer's latest WhatsApp message and return only JSON with these keys:
intent ("buy" | "rent" | null), area (Dubai area name or null), budget (number in AED or null),
timeline (short text like "ASAP", "next month", "in 3 months" or null), name (person's name or null),
wantsHuman (true if they ask for a person, are upset, or ask something only a human agent can answer),
confident (false if you cannot tell what they mean).
Only fill a field if the message states it. "known" holds fields already captured and "asked" is the field we just asked about.`;

function llmConfigFromEnv(env = process.env) {
  if (!env.OPENAI_API_KEY) return null;
  return {
    apiKey: env.OPENAI_API_KEY,
    baseUrl: (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
    model: env.OPENAI_MODEL || 'gpt-4o-mini',
  };
}

function makeLlmExtractor(cfg, fetchImpl = fetch) {
  return async (text, session) => {
    const res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: JSON.stringify({ known: session.lead, asked: session.asked, message: text }) },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
    const data = await res.json();
    return JSON.parse(data.choices[0].message.content);
  };
}

// Model output is untrusted: keep only well-formed values.
function sanitize(x) {
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 60) : null);
  const budget = Number(x?.budget);
  return {
    intent: x?.intent === 'buy' || x?.intent === 'rent' ? x.intent : null,
    area: str(x?.area),
    budget: Number.isFinite(budget) && budget >= 1000 ? Math.round(budget) : null,
    timeline: str(x?.timeline),
    name: str(x?.name) && titleCase(str(x.name)),
    wantsHuman: x?.wantsHuman === true,
    confident: x?.confident !== false,
  };
}

// ---------- slots and booking ----------

function slotLabel(y, mo, d, h) {
  const dow = new Date(Date.UTC(y, mo, d)).getUTCDay();
  return `${DAYS[dow]} ${d} ${MONTHS[mo]}, ${String(h).padStart(2, '0')}:00`;
}

// Next three viewing slots in Dubai time, skipping Sundays. The n8n workflow reads real ones from Google Calendar.
function generateSlots(now = new Date(), busy = []) {
  const slots = [];
  const local = new Date(now.getTime() + DUBAI_OFFSET_H * 3600e3);
  for (let dayOffset = 1; slots.length < 3 && dayOffset < 14; dayOffset++) {
    const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + dayOffset));
    if (day.getUTCDay() === 0) continue;
    for (const h of [11, 16]) {
      const start = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h - DUBAI_OFFSET_H));
      if (busy.includes(start.toISOString()) || slots.length >= 3) continue;
      slots.push({ id: slots.length + 1, start: start.toISOString(), label: slotLabel(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h) });
    }
  }
  return slots;
}

function parsePick(text, slots) {
  const t = text.toLowerCase();
  const ord = { first: 1, '1st': 1, one: 1, second: 2, '2nd': 2, two: 2, third: 3, '3rd': 3, three: 3, last: slots.length };
  let m = t.match(/\b([1-9])\b(?!\s*(?:pm|am|:|bed))/);
  if (m) return slots.find((s) => s.id === Number(m[1])) || null;
  m = t.match(/\b(first|1st|one|second|2nd|two|third|3rd|three|last)\b/);
  if (m) return slots.find((s) => s.id === ord[m[1]]) || null;
  const byDay = slots.filter((s) => t.includes(s.label.slice(0, 3).toLowerCase()));
  if (byDay.length === 1) return byDay[0];
  if (byDay.length > 1) {
    const pm = /\b(4|16|afternoon|pm)\b/.test(t);
    const am = /\b(11|morning|am)\b/.test(t);
    if (pm !== am) return byDay.find((s) => s.label.endsWith(pm ? '16:00' : '11:00')) || null;
  }
  return null;
}

// ---------- formatting ----------

function formatBudget(n) {
  return n == null ? null : `AED ${n.toLocaleString('en-US')}`;
}

function summarize(captured, lead) {
  const parts = [];
  if (captured.includes('intent')) parts.push(lead.intent === 'rent' ? 'renting' : 'buying');
  if (captured.includes('area')) parts.push(`in ${lead.area}`);
  if (captured.includes('budget')) parts.push(`budget ${formatBudget(lead.budget)}`);
  if (captured.includes('timeline')) parts.push(`timeline ${lead.timeline}`);
  if (captured.includes('name')) parts.push(`name ${lead.name}`);
  return parts.length ? `Noted: ${parts.join(', ')}.` : '';
}

function toRow(s) {
  return {
    phone: s.phone,
    name: s.lead.name,
    intent: s.lead.intent,
    area: s.lead.area,
    budget: formatBudget(s.lead.budget),
    timeline: s.lead.timeline,
    status: s.stage,
    viewing: s.booking ? s.booking.slot.label : null,
    updated: s.updatedAt,
  };
}

// ---------- main entry ----------

function defaultExtractor() {
  const cfg = llmConfigFromEnv();
  return cfg ? makeLlmExtractor(cfg) : null;
}

/**
 * Handle one inbound message. Mutates `session` and returns the replies to send.
 * opts.extractor: async (text, session) => fields. null forces rules. Default: LLM if OPENAI_API_KEY is set.
 * opts.now: Date used for slots and timestamps.
 */
async function handleMessage(session, rawText, opts = {}) {
  const now = opts.now || new Date();
  const extractor = 'extractor' in opts ? opts.extractor : defaultExtractor();
  const text = typeof rawText === 'string' ? rawText.replace(/\s+/g, ' ').trim().slice(0, 1000) : '';
  const firstTurn = session.turns === 0;
  session.turns++;
  session.updatedAt = now.toISOString();
  const replies = [];
  const event = (type, detail) => session.events.push({ type, detail, at: now.toISOString() });

  const handover = (reason) => {
    session.stage = 'handover';
    session.handoverReason = reason;
    event('handover', reason);
    replies.push('I am passing you to one of our agents now. They can see everything you told me and will reply here shortly.');
    return { replies, session };
  };

  if (session.stage === 'handover') {
    replies.push('Thanks. An agent has your details and will reply here shortly.');
    return { replies, session };
  }

  if (!text) {
    replies.push(session.asked ? `Sorry, I did not catch that. ${QUESTIONS[session.asked](session.lead)}` : 'Sorry, I did not catch that. Are you looking to buy or rent?');
    return { replies, session };
  }

  if (HANDOVER_RE.test(text)) return handover('customer asked for a person');

  if (session.stage === 'booked') {
    replies.push(`You are booked for ${session.booking.slot.label}. Reply "agent" any time to talk to a person.`);
    return { replies, session };
  }

  if (session.stage === 'offered') {
    const pick = parsePick(text, session.slots);
    if (!pick) {
      if (/\b(none|other|different|another|later|not these)\b/i.test(text)) return handover('needs a different viewing time');
      session.misses++;
      if (session.misses >= 2) return handover('could not understand slot choice');
      replies.push(`Please reply with 1, 2 or 3:\n${session.slots.map((s) => `${s.id}. ${s.label}`).join('\n')}`);
      return { replies, session };
    }
    const start = new Date(pick.start);
    // Remind the day before, or 2 hours before if the viewing is sooner than that.
    let remind = start.getTime() - 24 * 3600e3;
    if (remind < now.getTime()) remind = Math.max(start.getTime() - 2 * 3600e3, now.getTime());
    const reminderAt = new Date(remind);
    session.booking = { slot: pick, ref: `HK-${pick.start.slice(5, 10).replace('-', '')}${session.phone.replace(/\D/g, '').slice(-2)}`, reminderAt: reminderAt.toISOString() };
    session.stage = 'booked';
    session.misses = 0;
    event('calendar', `Viewing booked ${pick.label}`);
    event('reminder', `WhatsApp reminder scheduled ${reminderAt.toISOString()}`);
    replies.push(`Booked. ${session.lead.name}, your viewing is on ${pick.label} (ref ${session.booking.ref}). An agent will send the address and listings that match your budget. I will remind you the day before.`);
    return { replies, session };
  }

  // qualifying
  let found;
  if (extractor) {
    try {
      found = sanitize(await extractor(text, session));
    } catch (err) {
      event('llm_error', `${err.message}. Used rules for this message.`);
      found = ruleExtract(text, session);
    }
  } else {
    found = ruleExtract(text, session);
  }

  if (found.wantsHuman) return handover('customer asked for a person');
  if (!found.confident) return handover('model was unsure');

  const captured = [];
  for (const f of FIELDS) {
    if (found[f] != null && found[f] !== session.lead[f]) {
      session.lead[f] = found[f];
      captured.push(f);
    }
  }
  if (captured.length) event('crm', `Lead updated: ${captured.join(', ')}`);

  if (!captured.length && !firstTurn) {
    session.misses++;
    if (session.misses >= 2) return handover('could not understand the customer');
  } else if (captured.length) {
    session.misses = 0;
  }

  const next = FIELDS.find((f) => session.lead[f] == null);
  const ack = summarize(captured, session.lead);
  if (next) {
    session.asked = next;
    const greet = firstTurn && !captured.length ? 'Hi, thanks for messaging Harbor & Key Properties. I can help you find a place and book a viewing. ' : '';
    replies.push(`${greet}${ack ? ack + ' ' : ''}${QUESTIONS[next](session.lead)}`.trim());
    return { replies, session };
  }

  session.asked = null;
  session.stage = 'offered';
  session.slots = opts.slots || generateSlots(now);
  event('calendar', `Offered ${session.slots.length} free slots`);
  const offerAck = summarize(captured.filter((f) => f !== 'name'), session.lead); // the name is used in the greeting
  replies.push(`${offerAck ? offerAck + ' ' : ''}Thanks ${session.lead.name}. I can book a viewing at one of these times:\n${session.slots.map((s) => `${s.id}. ${s.label}`).join('\n')}\nReply with 1, 2 or 3.`);
  return { replies, session };
}

module.exports = { newSession, handleMessage, toRow, generateSlots, parsePick, ruleExtract, sanitize, llmConfigFromEnv, makeLlmExtractor, formatBudget };
