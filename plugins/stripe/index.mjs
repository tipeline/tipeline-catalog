/**
 * Stripe plugin — customers, payment links, payments, invoices,
 * subscriptions and refunds, via the Stripe API.
 *
 * Install: run `npm run sync` in tipeline-catalog, which copies this folder
 * to ~/.tipeline/plugins/stripe. No npm dependencies — everything runs on
 * Node's built-in fetch.
 *
 * Auth: every action takes a secret key as `secretKey`. Use a test-mode key
 * (sk_test_...) while building: Dashboard → Developers → API keys. A
 * restricted key (rk_...) with write access to Customers, Payment Links,
 * Products, Prices, Invoices and Refunds, and read access to the rest, also
 * works. Workflows read it from ~/.tipeline/.env as {{ _env.STRIPE_SECRET_KEY }}.
 *
 * Amounts: params take amounts in normal units (19.99), not cents, and
 * results give both: `amount` (19.99) and `amountCents` (1999). Zero-decimal
 * currencies (JPY, KRW...) have no cents. Currencies are 3-letter codes.
 *
 * Requests are form-encoded (a[b]=c), as Stripe requires; responses are
 * simplified. Every create action sends an idempotency key, so a retried
 * request doesn't charge or create twice.
 *
 * Usage in a task YAML: see plugins/stripe/examples/stripe-demo.yml
 */

import crypto from 'node:crypto';

const API_URL = 'https://api.stripe.com/v1';

// Currencies whose smallest unit is the unit itself.
const ZERO_DECIMAL = new Set(['bif', 'clp', 'djf', 'gnf', 'jpy', 'kmf', 'krw', 'mga', 'pyg', 'rwf', 'ugx', 'vnd', 'vuv', 'xaf', 'xof', 'xpf']);

function requireParam(params, name, actionName) {
  const value = params?.[name];
  if (value === undefined || value === null || value === '') {
    throw new Error(`stripe.${actionName}: "${name}" param is required`);
  }
  return value;
}

// metadata/items are structural — a literal JSON value typed in the
// builder's textarea arrives as a string and needs parsing; a value resolved
// from a {= name =} reference is already an object and passes through.
function parseJsonParam(value, name, actionName) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(
      `stripe.${actionName}: "${name}" must be valid JSON, or a {= variable =} reference to an existing variable`
    );
  }
}

function isTrue(value) {
  return value === true || value === 'true';
}

function toCents(amount, currency, actionName) {
  const number = Number(amount);
  if (!Number.isFinite(number) || number < 0) throw new Error(`stripe.${actionName}: "${amount}" is not an amount`);
  return ZERO_DECIMAL.has(String(currency).toLowerCase()) ? Math.round(number) : Math.round(number * 100);
}

function fromCents(cents, currency) {
  if (cents === null || cents === undefined) return null;
  return ZERO_DECIMAL.has(String(currency).toLowerCase()) ? cents : cents / 100;
}

// { a: { b: 'c' }, items: [{ price: 'p' }] } → a[b]=c&items[0][price]=p
function formEncode(value, prefix = '', out = new URLSearchParams()) {
  if (value === undefined) return out;
  if (value === null) {
    out.append(prefix, '');
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => formEncode(item, `${prefix}[${i}]`, out));
  } else if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) formEncode(child, prefix ? `${prefix}[${key}]` : key, out);
  } else {
    out.append(prefix, String(value));
  }
  return out;
}

async function stripeFetch(path, secretKey, { method = 'GET', body, query, idempotent = false } = {}) {
  const key = String(secretKey).trim();
  if (!/^(sk|rk)_(test|live)_/.test(key)) {
    throw new Error('stripe: "secretKey" must be a secret or restricted key (sk_test_..., rk_test_..., or the live ones)');
  }
  const search = query ? `?${formEncode(query)}` : '';
  const response = await fetch(`${API_URL}${path}${search}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotent ? { 'Idempotency-Key': crypto.randomUUID() } : {}),
    },
    ...(body ? { body: formEncode(body).toString() } : {}),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: { message: text } };
  }
  if (!response.ok) {
    const error = data.error ?? {};
    const detail = [error.message, error.param ? `(param: ${error.param})` : ''].filter(Boolean).join(' ');
    throw new Error(`Stripe API error: ${response.status} ${response.statusText} - ${detail || text}`);
  }
  return data;
}

// List endpoints page with starting_after; search endpoints with next_page.
async function listAll(path, secretKey, query, max) {
  const items = [];
  let cursor;
  let page;
  do {
    const isSearch = path.endsWith('/search');
    const data = await stripeFetch(path, secretKey, {
      query: {
        ...query,
        limit: Math.min(max - items.length, 100),
        ...(cursor ? (isSearch ? { page } : { starting_after: cursor }) : {}),
      },
    });
    items.push(...data.data);
    cursor = data.has_more ? data.data[data.data.length - 1]?.id : null;
    page = data.next_page;
  } while (cursor && items.length < max);
  return items.slice(0, max);
}

// "2026-10-01" → unix seconds, for created[gte] filters.
function unixOf(value, actionName, name) {
  if (value === undefined || value === null || value === '') return undefined;
  const ms = new Date(value).getTime();
  if (Number.isNaN(ms)) throw new Error(`stripe.${actionName}: "${name}" is not a date: ${value}`);
  return Math.floor(ms / 1000);
}

const isoOf = (seconds) => (seconds ? new Date(seconds * 1000).toISOString() : null);

// Stripe search query values are quoted; escape quotes inside.
const quoted = (value) => `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function metadataOf(params, actionName) {
  const metadata = parseJsonParam(params?.metadata, 'metadata', actionName);
  return metadata && Object.keys(metadata).length ? metadata : undefined;
}

function simplifyCustomer(c) {
  return {
    id: c.id,
    email: c.email ?? null,
    name: c.name ?? null,
    phone: c.phone ?? null,
    description: c.description ?? null,
    currency: c.currency ?? null,
    balance: fromCents(c.balance ?? 0, c.currency ?? 'usd'),
    delinquent: Boolean(c.delinquent),
    metadata: c.metadata ?? {},
    created: isoOf(c.created),
    url: `https://dashboard.stripe.com/${c.livemode ? '' : 'test/'}customers/${c.id}`,
  };
}

function simplifyPayment(p) {
  return {
    id: p.id,
    amount: fromCents(p.amount, p.currency),
    amountCents: p.amount,
    amountReceived: fromCents(p.amount_received ?? 0, p.currency),
    currency: p.currency,
    status: p.status,
    customer: typeof p.customer === 'object' ? p.customer?.id : (p.customer ?? null),
    description: p.description ?? null,
    receiptEmail: p.receipt_email ?? null,
    metadata: p.metadata ?? {},
    created: isoOf(p.created),
    url: `https://dashboard.stripe.com/${p.livemode ? '' : 'test/'}payments/${p.id}`,
  };
}

function simplifyInvoice(i) {
  return {
    id: i.id,
    number: i.number ?? null,
    status: i.status,
    customer: typeof i.customer === 'object' ? i.customer?.id : i.customer,
    customerEmail: i.customer_email ?? null,
    currency: i.currency,
    total: fromCents(i.total, i.currency),
    amountDue: fromCents(i.amount_due, i.currency),
    amountPaid: fromCents(i.amount_paid, i.currency),
    dueDate: isoOf(i.due_date),
    created: isoOf(i.created),
    hostedUrl: i.hosted_invoice_url ?? null,
    pdf: i.invoice_pdf ?? null,
    lines: (i.lines?.data ?? []).map((l) => ({ description: l.description, amount: fromCents(l.amount, i.currency), quantity: l.quantity })),
  };
}

function simplifySubscription(s) {
  const items = s.items?.data ?? [];
  return {
    id: s.id,
    status: s.status,
    customer: typeof s.customer === 'object' ? s.customer?.id : s.customer,
    items: items.map((item) => ({
      price: item.price?.id,
      product: typeof item.price?.product === 'object' ? item.price.product.id : item.price?.product,
      amount: fromCents(item.price?.unit_amount, item.price?.currency),
      currency: item.price?.currency,
      interval: item.price?.recurring?.interval ?? null,
      quantity: item.quantity,
    })),
    cancelAtPeriodEnd: Boolean(s.cancel_at_period_end),
    // Current period dates moved from the subscription onto its items.
    currentPeriodEnd: isoOf(s.current_period_end ?? items[0]?.current_period_end),
    created: isoOf(s.created),
    canceledAt: isoOf(s.canceled_at),
  };
}

const KEY_PARAM = {
  name: 'secretKey',
  type: 'string',
  label: 'Secret Key',
  description: 'A secret key, e.g. {{ _env.STRIPE_SECRET_KEY }}. Use sk_test_... while testing.',
  required: true,
};

const CURRENCY_PARAM = { name: 'currency', type: 'string', label: 'Currency', description: '3-letter code, e.g. usd, eur.', default: 'usd' };

const METADATA_PARAM = {
  name: 'metadata',
  type: 'variable',
  component: 'textarea',
  label: 'Metadata',
  description: 'Your own key-value pairs, e.g. { "orderId": "1042" }.',
};

const LIST_PARAMS = [
  { name: 'after', type: 'date', component: 'datetime', label: 'Created after' },
  { name: 'before', type: 'date', component: 'datetime', label: 'Created before' },
  { name: 'maxResults', type: 'number', label: 'Max results', default: 50, min: 1, max: 10000 },
];

function createdRange(params, actionName) {
  const gte = unixOf(params?.after, actionName, 'after');
  const lte = unixOf(params?.before, actionName, 'before');
  return gte || lte ? { created: { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } } : {};
}

// A customer ID, or an email → the first customer with it.
async function customerIdOf(secretKey, value, actionName) {
  const text = String(value).trim();
  if (text.startsWith('cus_')) return text;
  if (!text.includes('@')) throw new Error(`stripe.${actionName}: "customer" must be a customer ID (cus_...) or an email`);
  const { data } = await stripeFetch('/customers', secretKey, { query: { email: text, limit: 1 } });
  if (!data.length) throw new Error(`stripe.${actionName}: no customer with email ${text}`);
  return data[0].id;
}

export default {
  group: 'stripe',
  name: 'Stripe',
  description: 'Finds and creates Stripe customers, makes payment links and invoices, lists payments and subscriptions, and issues refunds.',
  author: 'Tipeline',
  version: '1.0.1',
  image: 'image.png',

  actions: {
    async searchCustomers(params) {
      const secretKey = requireParam(params, 'secretKey', 'searchCustomers');
      const max = Math.min(Math.max(Number(params?.maxResults) || 50, 1), 10000);
      const clauses = [];
      if (params?.email) clauses.push(`email:${quoted(params.email)}`);
      if (params?.name) clauses.push(`name~${quoted(params.name)}`);
      if (params?.query) clauses.push(String(params.query));
      // No search terms: list the newest customers instead.
      const customers = clauses.length
        ? await listAll('/customers/search', secretKey, { query: clauses.join(' AND ') }, max)
        : await listAll('/customers', secretKey, createdRange(params, 'searchCustomers'), max);
      return customers.map(simplifyCustomer);
    },

    async createCustomer(params) {
      const secretKey = requireParam(params, 'secretKey', 'createCustomer');
      if (!params?.email && !params?.name) throw new Error('stripe.createCustomer: pass an "email" or a "name"');
      const customer = await stripeFetch('/customers', secretKey, {
        method: 'POST',
        idempotent: true,
        body: {
          email: params?.email || undefined,
          name: params?.name || undefined,
          phone: params?.phone || undefined,
          description: params?.description || undefined,
          metadata: metadataOf(params, 'createCustomer'),
        },
      });
      return simplifyCustomer(customer);
    },

    // A shareable checkout link for one product at a fixed price. Creates the
    // product and price on the fly from name + amount, or uses a price ID.
    async createPaymentLink(params) {
      const secretKey = requireParam(params, 'secretKey', 'createPaymentLink');
      let price = params?.priceId ? String(params.priceId) : null;
      const currency = String(params?.currency || 'usd').toLowerCase();
      if (!price) {
        const name = requireParam(params, 'productName', 'createPaymentLink');
        const amount = requireParam(params, 'amount', 'createPaymentLink');
        const interval = params?.interval && params.interval !== 'once' ? params.interval : null;
        const created = await stripeFetch('/prices', secretKey, {
          method: 'POST',
          idempotent: true,
          body: {
            currency,
            unit_amount: toCents(amount, currency, 'createPaymentLink'),
            product_data: { name: String(name) },
            ...(interval ? { recurring: { interval } } : {}),
          },
        });
        price = created.id;
      }
      const link = await stripeFetch('/payment_links', secretKey, {
        method: 'POST',
        idempotent: true,
        body: {
          line_items: [{ price, quantity: Number(params?.quantity) || 1, ...(isTrue(params?.adjustableQuantity) ? { adjustable_quantity: { enabled: true } } : {}) }],
          metadata: metadataOf(params, 'createPaymentLink'),
          ...(params?.redirectUrl ? { after_completion: { type: 'redirect', redirect: { url: String(params.redirectUrl) } } } : {}),
          ...(isTrue(params?.collectAddress) ? { billing_address_collection: 'required' } : {}),
        },
      });
      return { id: link.id, url: link.url, active: link.active, price, metadata: link.metadata ?? {} };
    },

    async deactivatePaymentLink(params) {
      const secretKey = requireParam(params, 'secretKey', 'deactivatePaymentLink');
      const id = String(requireParam(params, 'paymentLink', 'deactivatePaymentLink')).trim();
      // A buy.stripe.com URL isn't an ID; look it up among recent links.
      let linkId = id;
      if (!id.startsWith('plink_')) {
        const links = await listAll('/payment_links', secretKey, {}, 1000);
        linkId = links.find((l) => l.url === id)?.id;
        if (!linkId) throw new Error(`stripe.deactivatePaymentLink: no payment link with URL ${id}`);
      }
      const link = await stripeFetch(`/payment_links/${linkId}`, secretKey, { method: 'POST', body: { active: false } });
      return { id: link.id, url: link.url, active: link.active };
    },

    async listPayments(params) {
      const secretKey = requireParam(params, 'secretKey', 'listPayments');
      const max = Math.min(Math.max(Number(params?.maxResults) || 50, 1), 10000);
      const customer = params?.customer ? await customerIdOf(secretKey, params.customer, 'listPayments') : undefined;
      const payments = await listAll('/payment_intents', secretKey, { ...createdRange(params, 'listPayments'), ...(customer ? { customer } : {}) }, max);
      const wanted = params?.status && params.status !== 'all' ? params.status : null;
      return payments.map(simplifyPayment).filter((p) => !wanted || p.status === wanted);
    },

    // Creates an invoice with line items, then optionally finalizes it and
    // emails it to the customer (only when "send" is on).
    async createInvoice(params) {
      const secretKey = requireParam(params, 'secretKey', 'createInvoice');
      const customer = await customerIdOf(secretKey, requireParam(params, 'customer', 'createInvoice'), 'createInvoice');
      const currency = String(params?.currency || 'usd').toLowerCase();
      const items = parseJsonParam(requireParam(params, 'items', 'createInvoice'), 'items', 'createInvoice');
      const list = Array.isArray(items) ? items : [items];
      if (!list.length) throw new Error('stripe.createInvoice: "items" needs at least one line');
      const daysUntilDue = Number(params?.daysUntilDue) || 30;

      const invoice = await stripeFetch('/invoices', secretKey, {
        method: 'POST',
        idempotent: true,
        body: {
          customer,
          currency,
          collection_method: 'send_invoice',
          days_until_due: daysUntilDue,
          // Only the items added below, not pending ones from elsewhere.
          pending_invoice_items_behavior: 'exclude',
          ...(params?.description ? { description: String(params.description) } : {}),
          metadata: metadataOf(params, 'createInvoice'),
        },
      });
      for (const item of list) {
        if (!item?.description || item.amount === undefined) {
          throw new Error('stripe.createInvoice: each item needs a "description" and an "amount", e.g. { "description": "Design", "amount": 500 }');
        }
        await stripeFetch('/invoiceitems', secretKey, {
          method: 'POST',
          idempotent: true,
          body: {
            customer,
            invoice: invoice.id,
            currency,
            description: String(item.description),
            quantity: Number(item.quantity) || 1,
            unit_amount_decimal: String(toCents(item.amount, currency, 'createInvoice')),
          },
        });
      }

      const mode = params?.finalize || 'draft';
      let result = invoice;
      if (mode === 'finalize' || mode === 'send') {
        result = await stripeFetch(`/invoices/${invoice.id}/finalize`, secretKey, { method: 'POST', body: { auto_advance: true } });
      }
      if (mode === 'send') {
        result = await stripeFetch(`/invoices/${invoice.id}/send`, secretKey, { method: 'POST' });
      }
      if (mode === 'draft') result = await stripeFetch(`/invoices/${invoice.id}`, secretKey);
      return simplifyInvoice(result);
    },

    // Draft invoices are deleted; finalized ones are voided (Stripe keeps them).
    async voidInvoice(params) {
      const secretKey = requireParam(params, 'secretKey', 'voidInvoice');
      const id = String(requireParam(params, 'invoice', 'voidInvoice')).trim();
      const invoice = await stripeFetch(`/invoices/${id}`, secretKey);
      if (invoice.status === 'draft') {
        await stripeFetch(`/invoices/${id}`, secretKey, { method: 'DELETE' });
        return { id, status: 'deleted' };
      }
      return simplifyInvoice(await stripeFetch(`/invoices/${id}/void`, secretKey, { method: 'POST' }));
    },

    async listSubscriptions(params) {
      const secretKey = requireParam(params, 'secretKey', 'listSubscriptions');
      const max = Math.min(Math.max(Number(params?.maxResults) || 50, 1), 10000);
      const customer = params?.customer ? await customerIdOf(secretKey, params.customer, 'listSubscriptions') : undefined;
      const subscriptions = await listAll(
        '/subscriptions',
        secretKey,
        { status: params?.status || 'all', ...createdRange(params, 'listSubscriptions'), ...(customer ? { customer } : {}) },
        max
      );
      return subscriptions.map(simplifySubscription);
    },

    async createRefund(params) {
      const secretKey = requireParam(params, 'secretKey', 'createRefund');
      const payment = String(requireParam(params, 'payment', 'createRefund')).trim();
      const target = payment.startsWith('ch_') ? { charge: payment } : { payment_intent: payment };
      let amount;
      if (params?.amount !== undefined && params?.amount !== null && params?.amount !== '') {
        const intent = payment.startsWith('ch_') ? await stripeFetch(`/charges/${payment}`, secretKey) : await stripeFetch(`/payment_intents/${payment}`, secretKey);
        amount = toCents(params.amount, intent.currency, 'createRefund');
      }
      const refund = await stripeFetch('/refunds', secretKey, {
        method: 'POST',
        idempotent: true,
        body: {
          ...target,
          ...(amount !== undefined ? { amount } : {}),
          ...(params?.reason && params.reason !== 'none' ? { reason: params.reason } : {}),
          metadata: metadataOf(params, 'createRefund'),
        },
      });
      return {
        id: refund.id,
        status: refund.status,
        amount: fromCents(refund.amount, refund.currency),
        currency: refund.currency,
        payment: refund.payment_intent ?? refund.charge,
        reason: refund.reason ?? null,
        created: isoOf(refund.created),
      };
    },
  },

  params: {
    searchCustomers: [
      KEY_PARAM,
      { name: 'email', type: 'string', label: 'Email', description: 'Exact email.' },
      { name: 'name', type: 'string', label: 'Name contains' },
      { name: 'query', type: 'string', label: 'Search query', description: "Stripe search syntax, e.g. metadata['plan']:'pro'. Empty with no email/name = the newest customers." },
      ...LIST_PARAMS,
    ],
    createCustomer: [
      KEY_PARAM,
      { name: 'email', type: 'string', label: 'Email' },
      { name: 'name', type: 'string', label: 'Name' },
      { name: 'phone', type: 'string', label: 'Phone' },
      { name: 'description', type: 'string', label: 'Description' },
      METADATA_PARAM,
    ],
    createPaymentLink: [
      KEY_PARAM,
      { name: 'productName', type: 'string', label: 'Product', description: 'What is being sold. Needed unless you pass a Price ID.' },
      { name: 'amount', type: 'number', label: 'Price', description: 'In normal units, e.g. 19.99.', min: 0 },
      CURRENCY_PARAM,
      { name: 'interval', type: 'string', label: 'Charge', enum: ['once', 'day', 'week', 'month', 'year'], default: 'once', description: 'once = a single payment; otherwise a subscription.' },
      { name: 'priceId', type: 'string', label: 'Or Price ID', description: 'An existing price (price_...) instead of Product + Price.' },
      { name: 'quantity', type: 'number', label: 'Quantity', default: 1, min: 1 },
      { name: 'adjustableQuantity', type: 'boolean', label: 'Buyer can change quantity', default: false },
      { name: 'redirectUrl', type: 'string', label: 'After payment, go to', description: 'A URL to send buyers to after paying.' },
      { name: 'collectAddress', type: 'boolean', label: 'Ask for billing address', default: false },
      METADATA_PARAM,
    ],
    deactivatePaymentLink: [
      KEY_PARAM,
      { name: 'paymentLink', type: 'string', label: 'Payment link', description: 'Its ID (plink_...) or URL.', required: true },
    ],
    listPayments: [
      KEY_PARAM,
      { name: 'customer', type: 'string', label: 'Customer', description: 'Customer ID or email. Empty = all.' },
      {
        name: 'status',
        type: 'string',
        label: 'Status',
        enum: ['all', 'succeeded', 'processing', 'requires_payment_method', 'requires_action', 'canceled'],
        default: 'all',
      },
      ...LIST_PARAMS,
    ],
    createInvoice: [
      KEY_PARAM,
      { name: 'customer', type: 'string', label: 'Customer', description: 'Customer ID or email.', required: true },
      {
        name: 'items',
        type: 'variable',
        component: 'textarea',
        label: 'Lines',
        description: 'Lines as JSON, e.g. [{ "description": "Design", "amount": 500 }, { "description": "Hosting", "amount": 20, "quantity": 12 }]. Amounts in normal units.',
        required: true,
      },
      CURRENCY_PARAM,
      { name: 'daysUntilDue', type: 'number', label: 'Days to pay', default: 30, min: 1 },
      { name: 'description', type: 'string', component: 'textarea', label: 'Memo' },
      {
        name: 'finalize',
        type: 'string',
        label: 'Then',
        description: 'draft (default) leaves it to review in Stripe; finalize makes it payable (with a link); send also emails it to the customer.',
        enum: ['draft', 'finalize', 'send'],
        default: 'draft',
      },
      METADATA_PARAM,
    ],
    voidInvoice: [
      KEY_PARAM,
      { name: 'invoice', type: 'string', label: 'Invoice', description: 'Invoice ID (in_...). Drafts are deleted, finalized invoices voided.', required: true },
    ],
    listSubscriptions: [
      KEY_PARAM,
      { name: 'customer', type: 'string', label: 'Customer', description: 'Customer ID or email. Empty = all.' },
      {
        name: 'status',
        type: 'string',
        label: 'Status',
        enum: ['all', 'active', 'trialing', 'past_due', 'unpaid', 'canceled', 'incomplete', 'paused'],
        default: 'all',
      },
      ...LIST_PARAMS,
    ],
    createRefund: [
      KEY_PARAM,
      { name: 'payment', type: 'string', label: 'Payment', description: 'The payment (pi_...) or charge (ch_...) ID, e.g. {{ payments.first.id }}.', required: true },
      { name: 'amount', type: 'number', label: 'Amount', description: 'In normal units. Empty = refund all of it.', min: 0 },
      { name: 'reason', type: 'string', label: 'Reason', enum: ['none', 'requested_by_customer', 'duplicate', 'fraudulent'], default: 'none' },
      METADATA_PARAM,
    ],
  },

  returns: {
    searchCustomers: 'array',
    createCustomer: 'object',
    createPaymentLink: 'object',
    deactivatePaymentLink: 'object',
    listPayments: 'array',
    createInvoice: 'object',
    voidInvoice: 'object',
    listSubscriptions: 'array',
    createRefund: 'object',
  },

  docs: {
    searchCustomers: {
      description: 'Finds customers by email, name or a Stripe search query (or lists the newest). Returns id, email, name, metadata and dashboard url.',
      example:
        "- group: stripe\n  name: searchCustomers\n  params:\n    secretKey: '{{ _env.STRIPE_SECRET_KEY }}'\n    email: ana@example.com\n  destination: customers",
    },
    createCustomer: {
      description: 'Creates a customer. Returns its id.',
      example:
        "- group: stripe\n  name: createCustomer\n  params:\n    secretKey: '{{ _env.STRIPE_SECRET_KEY }}'\n    email: ana@example.com\n    name: Ana B\n    metadata: '{\"crmId\": \"42\"}'\n  destination: customer",
    },
    createPaymentLink: {
      description: 'Makes a shareable checkout link (buy.stripe.com) for a product at a price, one-off or recurring. Returns its url.',
      example:
        "- group: stripe\n  name: createPaymentLink\n  params:\n    secretKey: '{{ _env.STRIPE_SECRET_KEY }}'\n    productName: Consultation\n    amount: 90\n    currency: eur\n  destination: link",
    },
    deactivatePaymentLink: {
      description: 'Turns a payment link off so it no longer takes payments.',
      example:
        "- group: stripe\n  name: deactivatePaymentLink\n  params:\n    secretKey: '{{ _env.STRIPE_SECRET_KEY }}'\n    paymentLink: '{{ link.id }}'",
    },
    listPayments: {
      description: 'Lists payments (payment intents), newest first, with amount, currency, status, customer and dashboard url.',
      example:
        "- group: stripe\n  name: listPayments\n  params:\n    secretKey: '{{ _env.STRIPE_SECRET_KEY }}'\n    status: succeeded\n    after: '2026-10-01'\n  destination: payments",
    },
    createInvoice: {
      description: 'Creates an invoice with lines for a customer; leaves it as a draft, finalizes it, or also emails it. Returns number, totals, payment page and PDF links.',
      example:
        "- group: stripe\n  name: createInvoice\n  params:\n    secretKey: '{{ _env.STRIPE_SECRET_KEY }}'\n    customer: ana@example.com\n    items: '[{\"description\": \"Design\", \"amount\": 500}]'\n    finalize: finalize\n  destination: invoice",
    },
    voidInvoice: {
      description: 'Deletes a draft invoice, or voids a finalized one.',
      example:
        "- group: stripe\n  name: voidInvoice\n  params:\n    secretKey: '{{ _env.STRIPE_SECRET_KEY }}'\n    invoice: '{{ invoice.id }}'",
    },
    listSubscriptions: {
      description: 'Lists subscriptions with status, items (price, amount, interval), period end and cancellation.',
      example:
        "- group: stripe\n  name: listSubscriptions\n  params:\n    secretKey: '{{ _env.STRIPE_SECRET_KEY }}'\n    status: active\n  destination: subscriptions",
    },
    createRefund: {
      description: 'Refunds a payment in full or in part.',
      example:
        "- group: stripe\n  name: createRefund\n  params:\n    secretKey: '{{ _env.STRIPE_SECRET_KEY }}'\n    payment: '{{ payments.first.id }}'\n    amount: 10\n    reason: requested_by_customer\n  destination: refund",
    },
  },
};
