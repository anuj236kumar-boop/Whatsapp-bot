'use strict';

const express = require('express');
const crypto = require('node:crypto');

// ---------- Configuration ----------
const required = ['WHATSAPP_TOKEN', 'PHONE_NUMBER_ID', 'VERIFY_TOKEN', 'APP_SECRET'];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const {
  WHATSAPP_TOKEN, PHONE_NUMBER_ID, VERIFY_TOKEN, APP_SECRET,
  ANTHROPIC_API_KEY, NOTES_URL, ADMIN_NUMBER,
  GRAPH_API_VERSION = 'v27.0',
  AI_MODEL = 'claude-haiku-5-5',
  BUSINESS_NAME = 'Our Business',
  BUSINESS_INFO = '',
  PORT = 3000,
} = process.env;
const AI_DAILY_LIMIT = Number(process.env.AI_DAILY_LIMIT_PER_USER) || 20;

// ---------- In-memory state (resets on restart; use Redis/a DB to persist) ----------
const seen = new Map();     // message id -> time (Meta can deliver twice)
const rate = new Map();     // user -> { count, start }
const aiUsage = new Map();  // user -> { count, day }
const paused = new Map();   // user -> pause expiry (human handoff)

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

setInterval(() => {
  const now = Date.now();
  for (const [k, t] of seen) if (now - t > 24 * HOUR) seen.delete(k);
  for (const [k, v] of rate) if (now - v.start > MINUTE) rate.delete(k);
  for (const [k, t] of paused) if (now > t) paused.delete(k);
  const today = new Date().toISOString().slice(0, 10);
  for (const [k, v] of aiUsage) if (v.day !== today) aiUsage.delete(k);
}, 10 * MINUTE).unref();

// Allows 10 messages a minute per user
function checkRate(user) {
  const now = Date.now();
  let entry = rate.get(user);
  if (!entry || now - entry.start > MINUTE) entry = { count: 0, start: now };
  entry.count += 1;
  rate.set(user, entry);
  if (entry.count <= 10) return 'ok';
  return entry.count === 11 ? 'warn' : 'drop'; // warn once, then stay silent
}

// ---------- WhatsApp API helpers ----------
// Users with WhatsApp usernames may have no phone number, only a
// business-scoped user ID such as "US.1234..."; that goes in "recipient".
const address = (user) => (/^[A-Z]{2}\./.test(user) ? { recipient: user } : { to: user });

async function callWhatsApp(payload) {
  const res = await fetch(
    `https://graph.facebook.com/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ messaging_product: 'whatsapp', ...payload }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!res.ok) throw new Error(`WhatsApp API ${res.status}: ${await res.text()}`);
}

const send = (user, message) => callWhatsApp({ ...address(user), ...message });

const sendText = (user, body) =>
  send(user, { type: 'text', text: { body: body.slice(0, 4096), preview_url: false } });

// WhatsApp allows at most 3 reply buttons, with titles up to 20 characters
const sendButtons = (user, body, buttons) =>
  send(user, {
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: body.slice(0, 1024) },
      action: {
        buttons: buttons.map(([id, title]) => ({ type: 'reply', reply: { id, title } })),
      },
    },
  });

const sendMenu = (user) =>
  sendButtons(
    user,
    `Welcome to ${BUSINESS_NAME}!\n\n` +
      '/help - show this menu\n' +
      '/notes - get study notes (PDF)\n' +
      '/ask <question> - ask about our courses or your studies\n' +
      '/human - talk to our team',
    [['notes', 'Get notes'], ['ask', 'Ask a question'], ['human', 'Talk to a person']],
  );

async function sendNotes(user) {
  if (!NOTES_URL?.startsWith('https://')) {
    return sendText(user, 'Notes are not available yet. Type /human to reach our team.');
  }
  return send(user, {
    type: 'document',
    document: { link: NOTES_URL, filename: 'study-notes.pdf', caption: 'Here are your notes.' },
  });
}

async function handoff(user) {
  paused.set(user, Date.now() + 12 * HOUR);
  await sendText(user, 'Our team will reply here soon. Type /menu to return to the bot.');
  console.log(`HANDOFF requested by ${user}`);
  // Delivery only works if the admin messaged this bot within the last 24 hours
  if (ADMIN_NUMBER) {
    await sendText(ADMIN_NUMBER, `Customer ${user} asked for a person.`)
      .catch((err) => console.error('Admin alert failed:', err.message));
  }
}

// ---------- AI ----------
// Meta's terms bar general-purpose AI assistants in most countries,
// so the prompt keeps answers tied to your business.
const SYSTEM_PROMPT = `You are the WhatsApp support assistant for ${BUSINESS_NAME}.
Business information: ${BUSINESS_INFO}
Only answer questions about this business, its services, or the subjects it teaches.
Politely decline anything else in one sentence and suggest /help.
Never invent prices, dates or policies; if unknown, suggest /human.
Keep replies under 120 words, plain text.`;

async function answerWithAI(user, question) {
  if (!ANTHROPIC_API_KEY) return sendText(user, 'AI answers are off. Type /human for help.');
  if (question.length > 1000) return sendText(user, 'Please keep it under 1000 characters.');

  const today = new Date().toISOString().slice(0, 10);
  let usage = aiUsage.get(user);
  if (!usage || usage.day !== today) usage = { count: 0, day: today };
  if (usage.count >= AI_DAILY_LIMIT) {
    return sendText(user, "You've reached today's question limit. Type /human for help.");
  }
  usage.count += 1;
  aiUsage.set(user, usage);

  let answer;
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: AI_MODEL,
        max_tokens: 1024,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: question }],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`AI API ${res.status}: ${await res.text()}`);
    const data = await res.json();
    answer = (data.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
      .trim();
    if (!answer) throw new Error('AI returned no text');
  } catch (err) {
    console.error(err.message);
    answer = "Sorry, I couldn't answer just now. Try again, or type /human.";
  }
  return sendText(user, answer);
}

// ---------- Routing ----------
async function route(user, message) {
  let input = '';
  if (message.type === 'text') input = message.text?.body?.trim() ?? '';
  else if (message.type === 'interactive') {
    const id = message.interactive?.button_reply?.id;
    input = id ? `/${id}` : '';
  }

  const [first = ''] = input.split(/\s+/);
  const command = first.toLowerCase();
  const rest = input.slice(first.length).trim();

  if (paused.has(user) && Date.now() < paused.get(user)) {
    if (command !== '/menu') return; // a human is handling this chat
    paused.delete(user);
  }

  if (!input) return sendText(user, 'I can only read text and button taps. Type /help.');

  switch (command) {
    case '/help':
    case '/menu':
    case '/start':
      return sendMenu(user);
    case '/notes':
      return sendNotes(user);
    case '/human':
      return handoff(user);
    case '/ask':
      return rest
        ? answerWithAI(user, rest)
        : sendText(user, 'Type your question like this:\n/ask What are your class timings?');
    default:
      // Automated responses for common words
      if (/^(hi|hii+|hello|hey|namaste)\b[\s!.]*$/i.test(input)) return sendMenu(user);
      if (/^(thanks|thank you)[\s!.]*$/i.test(input)) return sendText(user, "You're welcome!");
      if (command.startsWith('/')) return sendText(user, 'Unknown command. Type /help.');
      return answerWithAI(user, input);
  }
}

async function handleMessage(message) {
  const user = message?.from || message?.from_user_id;
  if (!user || !message.id || seen.has(message.id)) return;
  seen.set(message.id, Date.now());
  if (message.type === 'reaction' || message.type === 'system') return;

  const status = checkRate(user);
  if (status === 'drop') return;

  try {
    await callWhatsApp({ status: 'read', message_id: message.id })
      .catch((err) => console.error(err.message));
    if (status === 'warn') return await sendText(user, 'Too many messages. Please wait a minute.');
    await route(user, message);
  } catch (err) {
    console.error(`Failed to handle ${message.id}:`, err.message);
  }
}

// ---------- Server ----------
const app = express();
app.disable('x-powered-by');

app.get('/', (_req, res) => res.send('OK'));

// Meta calls this once to verify your webhook
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.type('text/plain').send(String(challenge));
  }
  return res.sendStatus(403);
});

// Proves the request really came from Meta
function validSignature(req) {
  const header = req.get('x-hub-signature-256') || '';
  if (!Buffer.isBuffer(req.body)) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(req.body).digest('hex');
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/webhook', express.raw({ type: 'application/json', limit: '3mb' }), (req, res) => {
  if (!validSignature(req)) return res.sendStatus(401);

  let body;
  try {
    body = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.sendStatus(400);
  }

  res.sendStatus(200); // acknowledge fast, then process

  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      // Ignore events for other numbers on the same account
      if (change?.value?.metadata?.phone_number_id !== PHONE_NUMBER_ID) continue;
      for (const message of change.value.messages ?? []) {
        handleMessage(message).catch((err) => console.error(err));
      }
      for (const s of change.value.statuses ?? []) {
        if (s.status === 'failed') console.error('Delivery failed:', JSON.stringify(s.errors));
      }
    }
  }
});

app.use((err, _req, res, _next) => {
  console.error('Request error:', err.message);
  if (!res.headersSent) res.sendStatus(err.status || 500);
});

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

app.listen(PORT, () => console.log(`Bot listening on port ${PORT}`));
