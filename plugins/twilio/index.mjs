/**
 * Twilio plugin — send SMS and WhatsApp messages, list and read messages,
 * and make phone calls that speak a text, via the Twilio REST API
 * (2010-04-01).
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/twilio. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes the Account SID and Auth Token from the Twilio
 * Console home page (`accountSid`, `authToken`). Workflows read them from
 * ~/.tipeline/.env as {{ _env.TWILIO_ACCOUNT_SID }} and
 * {{ _env.TWILIO_AUTH_TOKEN }}. An API key works too: pass its SID (SK...)
 * as `apiKeySid` and its secret as `authToken`.
 *
 * Numbers are E.164 (+14155550123); spaces, dashes and brackets are removed.
 * Trial accounts can only send to verified numbers (Console → Phone Numbers →
 * Verified Caller IDs) and prefix messages with "Sent from your Twilio trial
 * account". WhatsApp needs the sandbox (Console → Messaging → Try it out →
 * Send a WhatsApp message), whose number is +14155238886, until you have an
 * approved WhatsApp sender.
 *
 * Usage in a task YAML: see plugins/twilio/examples/twilio-demo.yml
 */

const API_URL = 'https://api.twilio.com';

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`twilio.${actionName}: "${name}" param is required`);
  }
  return value;
}

// variables is structural — a literal JSON object typed in the builder's
// textarea arrives as a string and needs parsing; a value resolved from a
// {= name =} reference is already an object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `twilio.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

// Lists (media URLs) come as an array from a {= name =} reference, a JSON
// array typed in a textarea, or a comma/newline-separated string.
function parseList(value) {
  if (value === undefined || value === null || value === '') return [];
  if (Array.isArray(value)) return value.map(String).filter(Boolean);
  const text = String(value).trim();
  if (text.startsWith('[')) {
    try {
      return JSON.parse(text).map(String).filter(Boolean);
    } catch {
      // fall through to splitting
    }
  }
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function credentials(params, actionName) {
  const accountSid = String(requireParam(params, 'accountSid', actionName)).trim();
  const authToken = String(requireParam(params, 'authToken', actionName)).trim();
  if (!/^AC[0-9a-f]{32}$/i.test(accountSid)) {
    throw new Error(`twilio.${actionName}: "accountSid" must be your Account SID (AC followed by 32 characters)`);
  }
  const user = params?.apiKeySid ? String(params.apiKeySid).trim() : accountSid;
  return { accountSid, authorization: `Basic ${Buffer.from(`${user}:${authToken}`).toString('base64')}` };
}

// Request bodies are form-encoded; repeated keys (MediaUrl) are allowed.
async function twilioFetch(creds, path, { method = 'GET', form, query } = {}) {
  const url = path.startsWith('/2010-04-01') ? `${API_URL}${path}` : `${API_URL}/2010-04-01/Accounts/${creds.accountSid}${path}`;
  const search = query ? `${url.includes('?') ? '&' : '?'}${new URLSearchParams(query)}` : '';
  let body;
  if (form) {
    body = new URLSearchParams();
    for (const [key, value] of Object.entries(form)) {
      if (value === undefined || value === null || value === '') continue;
      for (const v of [value].flat()) body.append(key, String(v));
    }
  }
  const response = await fetch(`${url}${search}`, {
    method,
    headers: {
      Authorization: creds.authorization,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    ...(body ? { body: body.toString() } : {}),
  });
  if (!response.ok) {
    const text = await response.text();
    let message = text;
    try {
      const data = JSON.parse(text);
      // Twilio's codes have help pages that say exactly what to fix.
      message = [data.message, data.code ? `(code ${data.code}, ${data.more_info ?? `https://www.twilio.com/docs/errors/${data.code}`})` : '']
        .filter(Boolean)
        .join(' ');
    } catch {
      // not JSON — keep the raw body
    }
    throw new Error(`Twilio API error: ${response.status} ${response.statusText} - ${message}`);
  }
  return response.status === 204 ? null : await response.json();
}

// "+1 (415) 555-0123" → "+14155550123"; "whatsapp:" kept when present.
function phoneOf(value, actionName, name) {
  const text = String(value ?? '').trim();
  const prefix = /^whatsapp:/i.test(text) ? 'whatsapp:' : '';
  const number = text.replace(/^whatsapp:/i, '').replace(/[\s().-]/g, '');
  // Alphanumeric sender IDs ("Acme") are only valid as the sender, and pass
  // through as typed.
  const senderId = name === 'from' && /^(?=.*[A-Za-z])[A-Za-z0-9 ]{1,11}$/.test(text);
  if (senderId) return text;
  if (!/^\+?\d{6,15}$/.test(number)) {
    throw new Error(`twilio.${actionName}: "${name}" must be a phone number like +14155550123, got "${value}"`);
  }
  return `${prefix}${number.startsWith('+') ? number : `+${number}`}`;
}

const asWhatsApp = (number) => (number.startsWith('whatsapp:') ? number : `whatsapp:${number}`);

function dateOf(value) {
  return value ? new Date(value).toISOString() : null;
}

function simplifyMessage(m) {
  return {
    sid: m.sid,
    status: m.status,
    direction: m.direction,
    from: m.from,
    to: m.to,
    body: m.body ?? '',
    media: Number(m.num_media ?? 0),
    segments: Number(m.num_segments ?? 1),
    price: m.price === null || m.price === undefined ? null : Math.abs(Number(m.price)),
    priceUnit: m.price_unit ?? null,
    errorCode: m.error_code ?? null,
    errorMessage: m.error_message ?? null,
    dateCreated: dateOf(m.date_created),
    dateSent: dateOf(m.date_sent),
  };
}

// <Say> text for a call; XML special characters escaped.
function sayTwiml(text, voice, language, repeat) {
  const escaped = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const attrs = [voice ? `voice="${voice}"` : '', language ? `language="${language}"` : '', repeat > 1 ? `loop="${repeat}"` : '']
    .filter(Boolean)
    .join(' ');
  return `<Response><Say${attrs ? ` ${attrs}` : ''}>${escaped}</Say></Response>`;
}

async function sendMessage(params, actionName, whatsapp) {
  const creds = credentials(params, actionName);
  let from = phoneOf(requireParam(params, 'from', actionName), actionName, 'from');
  let to = phoneOf(requireParam(params, 'to', actionName), actionName, 'to');
  if (whatsapp) {
    from = asWhatsApp(from);
    to = asWhatsApp(to);
  }
  const contentVariables = parseJsonParam(params?.templateVariables, 'templateVariables', actionName);
  if (!params?.body && !params?.mediaUrl && !params?.templateSid) {
    throw new Error(`twilio.${actionName}: pass a "body"${whatsapp ? ', a "templateSid"' : ''} or a "mediaUrl"`);
  }
  const message = await twilioFetch(creds, '/Messages.json', {
    method: 'POST',
    form: {
      From: from,
      To: to,
      Body: params?.body,
      MediaUrl: parseList(params?.mediaUrl),
      ...(params?.templateSid ? { ContentSid: String(params.templateSid), ContentVariables: contentVariables ? JSON.stringify(contentVariables) : undefined } : {}),
      ...(params?.statusCallback ? { StatusCallback: String(params.statusCallback) } : {}),
    },
  });
  return simplifyMessage(message);
}

const CREDENTIAL_PARAMS = [
  { name: 'accountSid', type: 'string', label: 'Account SID', description: 'e.g. {{ _env.TWILIO_ACCOUNT_SID }}.', required: true },
  { name: 'authToken', type: 'string', label: 'Auth Token', description: 'e.g. {{ _env.TWILIO_AUTH_TOKEN }} (or an API key secret).', required: true },
  { name: 'apiKeySid', type: 'string', label: 'API Key SID', description: 'Only when Auth Token is an API key secret: the key\'s SK... SID.' },
];

const MEDIA_PARAM = {
  name: 'mediaUrl',
  type: 'variable',
  component: 'textarea',
  label: 'Media URLs',
  description: 'Public URLs of images or PDFs to attach (MMS in the US/Canada, or WhatsApp), comma-separated or a list.',
};

export default {
  group: 'twilio',
  name: 'Twilio',
  description: 'Sends SMS and WhatsApp messages, lists and reads messages, and makes phone calls that speak a text, with Twilio.',
  author: 'Tipeline',
  version: '1.0.0',
  image: 'image.png',

  actions: {
    async sendSms(params) {
      return await sendMessage(params, 'sendSms', false);
    },

    async sendWhatsApp(params) {
      return await sendMessage(params, 'sendWhatsApp', true);
    },

    async listMessages(params) {
      const creds = credentials(params, 'listMessages');
      const max = Math.min(Math.max(Number(params?.maxResults) || 50, 1), 10000);
      const query = { PageSize: String(Math.min(max, 1000)) };
      if (params?.to) query.To = phoneOf(params.to, 'listMessages', 'to');
      if (params?.from) query.From = phoneOf(params.from, 'listMessages', 'from');
      // Twilio filters on the day: DateSent>=YYYY-MM-DD.
      if (params?.after) query['DateSent>'] = new Date(params.after).toISOString().slice(0, 10);
      if (params?.before) query['DateSent<'] = new Date(params.before).toISOString().slice(0, 10);

      const messages = [];
      let page = await twilioFetch(creds, '/Messages.json', { query });
      for (;;) {
        messages.push(...page.messages);
        if (!page.next_page_uri || messages.length >= max) break;
        page = await twilioFetch(creds, page.next_page_uri);
      }
      return messages.slice(0, max).map(simplifyMessage);
    },

    async getMessage(params) {
      const creds = credentials(params, 'getMessage');
      const sid = String(requireParam(params, 'messageSid', 'getMessage')).trim();
      return simplifyMessage(await twilioFetch(creds, `/Messages/${encodeURIComponent(sid)}.json`));
    },

    // Calls a number and reads a text aloud (TwiML <Say>), then hangs up.
    async makeCall(params) {
      const creds = credentials(params, 'makeCall');
      const from = phoneOf(requireParam(params, 'from', 'makeCall'), 'makeCall', 'from');
      const to = phoneOf(requireParam(params, 'to', 'makeCall'), 'makeCall', 'to');
      const text = requireParam(params, 'text', 'makeCall');
      const repeat = Math.min(Math.max(Number(params?.repeat) || 1, 1), 5);
      const call = await twilioFetch(creds, '/Calls.json', {
        method: 'POST',
        form: {
          From: from,
          To: to,
          Twiml: sayTwiml(text, params?.voice || undefined, params?.language || undefined, repeat),
          Timeout: params?.ringSeconds ? String(params.ringSeconds) : undefined,
          ...(params?.machineDetection && params.machineDetection !== 'off' ? { MachineDetection: 'Enable' } : {}),
        },
      });
      return {
        sid: call.sid,
        status: call.status,
        from: call.from,
        to: call.to,
        dateCreated: dateOf(call.date_created),
      };
    },
  },

  params: {
    sendSms: [
      ...CREDENTIAL_PARAMS,
      { name: 'from', type: 'string', label: 'From', description: 'Your Twilio number (+1...), or an alphanumeric sender ID where allowed.', required: true },
      { name: 'to', type: 'string', label: 'To', description: 'Phone number, e.g. +14155550123.', required: true },
      { name: 'body', type: 'string', component: 'textarea', label: 'Message', description: 'Up to 1600 characters; long texts go as several SMS.' },
      MEDIA_PARAM,
      { name: 'statusCallback', type: 'string', label: 'Status webhook', description: 'A URL Twilio calls as the message is delivered (or fails).' },
    ],
    sendWhatsApp: [
      ...CREDENTIAL_PARAMS,
      { name: 'from', type: 'string', label: 'From', description: 'Your WhatsApp sender, e.g. +14155238886 for the sandbox.', required: true },
      { name: 'to', type: 'string', label: 'To', description: 'Phone number; with the sandbox it must have joined it first.', required: true },
      { name: 'body', type: 'string', component: 'textarea', label: 'Message', description: 'Free text works within 24 hours of the person\'s last message; otherwise use a template.' },
      MEDIA_PARAM,
      { name: 'templateSid', type: 'string', label: 'Template', description: 'An approved Content template SID (HX...), for messages outside the 24-hour window.' },
      { name: 'templateVariables', type: 'variable', component: 'textarea', label: 'Template values', description: 'e.g. { "1": "Ana", "2": "12 Nov" }.' },
      { name: 'statusCallback', type: 'string', label: 'Status webhook' },
    ],
    listMessages: [
      ...CREDENTIAL_PARAMS,
      { name: 'to', type: 'string', label: 'To', description: 'Only messages to this number (whatsapp:+1... for WhatsApp).' },
      { name: 'from', type: 'string', label: 'From', description: 'Only messages from this number.' },
      { name: 'after', type: 'date', component: 'datetime', label: 'Sent on or after', description: 'Matched by day.' },
      { name: 'before', type: 'date', component: 'datetime', label: 'Sent before', description: 'Matched by day.' },
      { name: 'maxResults', type: 'number', label: 'Max messages', default: 50, min: 1, max: 10000 },
    ],
    getMessage: [
      ...CREDENTIAL_PARAMS,
      { name: 'messageSid', type: 'string', label: 'Message SID', description: 'SM... or MM..., e.g. {{ sent.sid }}.', required: true },
    ],
    makeCall: [
      ...CREDENTIAL_PARAMS,
      { name: 'from', type: 'string', label: 'From', description: 'Your Twilio number.', required: true },
      { name: 'to', type: 'string', label: 'To', description: 'Phone number to call.', required: true },
      { name: 'text', type: 'string', component: 'textarea', label: 'Say', description: 'What to say when they answer.', required: true },
      { name: 'voice', type: 'string', label: 'Voice', description: 'e.g. alice, man, woman, or a Polly/Google voice like Polly.Lucia. Empty = default.' },
      { name: 'language', type: 'string', label: 'Language', description: 'e.g. en-US, es-ES. Empty = en-US.' },
      { name: 'repeat', type: 'number', label: 'Say it times', default: 1, min: 1, max: 5 },
      { name: 'ringSeconds', type: 'number', label: 'Ring for (seconds)', default: 30, min: 5, max: 600 },
      { name: 'machineDetection', type: 'string', label: 'Detect voicemail', enum: ['off', 'on'], default: 'off' },
    ],
  },

  returns: {
    sendSms: 'object',
    sendWhatsApp: 'object',
    listMessages: 'array',
    getMessage: 'object',
    makeCall: 'object',
  },

  docs: {
    sendSms: {
      description: 'Sends an SMS (or MMS with media). Returns sid, status (queued, sent, delivered...), to, from, body and price.',
      example:
        "- group: twilio\n  name: sendSms\n  params:\n    accountSid: '{{ _env.TWILIO_ACCOUNT_SID }}'\n    authToken: '{{ _env.TWILIO_AUTH_TOKEN }}'\n    from: '{{ _env.TWILIO_FROM }}'\n    to: '+14155550123'\n    body: Your order has shipped.\n  destination: sent",
    },
    sendWhatsApp: {
      description: 'Sends a WhatsApp message: free text (within 24 hours of the last reply) or an approved template.',
      example:
        "- group: twilio\n  name: sendWhatsApp\n  params:\n    accountSid: '{{ _env.TWILIO_ACCOUNT_SID }}'\n    authToken: '{{ _env.TWILIO_AUTH_TOKEN }}'\n    from: '+14155238886'\n    to: '+34600000000'\n    body: Your appointment is tomorrow at 10:00.\n  destination: sent",
    },
    listMessages: {
      description: 'Lists sent and received messages, newest first, filtered by number and day.',
      example:
        "- group: twilio\n  name: listMessages\n  params:\n    accountSid: '{{ _env.TWILIO_ACCOUNT_SID }}'\n    authToken: '{{ _env.TWILIO_AUTH_TOKEN }}'\n    to: '{{ _env.TWILIO_FROM }}'\n    after: '2026-10-01'\n  destination: inbox",
    },
    getMessage: {
      description: "Returns one message, e.g. to check whether it was delivered (status) or why it failed (errorCode).",
      example:
        "- group: twilio\n  name: getMessage\n  params:\n    accountSid: '{{ _env.TWILIO_ACCOUNT_SID }}'\n    authToken: '{{ _env.TWILIO_AUTH_TOKEN }}'\n    messageSid: '{{ sent.sid }}'\n  destination: message",
    },
    makeCall: {
      description: 'Calls a number and reads a text aloud, then hangs up. Returns the call sid and status.',
      example:
        "- group: twilio\n  name: makeCall\n  params:\n    accountSid: '{{ _env.TWILIO_ACCOUNT_SID }}'\n    authToken: '{{ _env.TWILIO_AUTH_TOKEN }}'\n    from: '{{ _env.TWILIO_FROM }}'\n    to: '+14155550123'\n    text: The server is down. Check your email.\n  destination: call",
    },
  },
};
