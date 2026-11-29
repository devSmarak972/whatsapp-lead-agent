// Zero-dependency simulator server. Serves the chat page and runs agent.js.
// shortcut: sessions live in memory and vanish on restart, fine for a demo. The n8n workflow uses Google Sheets.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { newSession, handleMessage, toRow, llmConfigFromEnv } = require('./agent');

const PORT = Number(process.env.PORT) || 3000;
const PAGE = path.join(__dirname, 'public', 'index.html');
const sessions = new Map();

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10_000) reject(new Error('body too large'));
    });
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')); } catch { reject(new Error('invalid JSON')); }
    });
  });
}

function snapshot(s) {
  return {
    lead: s.lead, stage: s.stage, slots: s.slots, booking: s.booking, handoverReason: s.handoverReason,
    events: s.events.slice(-20),
    rows: [...sessions.values()].filter((x) => x.turns > 0).map(toRow),
  };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return fs.createReadStream(PAGE).pipe(res);
    }
    if (req.method === 'GET' && req.url === '/api/info') {
      const cfg = llmConfigFromEnv();
      return send(res, 200, { mode: cfg ? `LLM: ${cfg.model}` : 'Offline rules' });
    }
    if (req.method === 'POST' && (req.url === '/api/message' || req.url === '/api/reset')) {
      const body = await readJson(req);
      const phone = typeof body.phone === 'string' && /^\+?\d{6,15}$/.test(body.phone) ? body.phone : '+971500000000';
      if (req.url === '/api/reset' || !sessions.has(phone)) sessions.set(phone, newSession(phone));
      const s = sessions.get(phone);
      if (req.url === '/api/reset') return send(res, 200, snapshot(s));
      const { replies } = await handleMessage(s, body.text);
      return send(res, 200, { replies, ...snapshot(s) });
    }
    send(res, 404, { error: 'not found' });
  } catch (err) {
    send(res, 400, { error: err.message });
  }
});

server.listen(PORT, () => {
  const cfg = llmConfigFromEnv();
  console.log(`Harbor & Key simulator on http://localhost:${PORT} (${cfg ? `LLM ${cfg.model}` : 'offline rules'})`);
});
