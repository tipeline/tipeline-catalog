import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mockFetch } from '../../../scripts/test-helpers.mjs';
import plugin from '../index.mjs';

const { actions } = plugin;
const secretKey = 'sk_test_123';
let fetchMock;

afterEach(() => fetchMock?.restore());

const form = (call) => new URLSearchParams(String(call.body));

test('createCustomer form-encodes nested metadata and sends an idempotency key', async () => {
  fetchMock = mockFetch(() => ({ json: { id: 'cus_1', email: 'ana@x.test', livemode: false, created: 1761400000 } }));

  const customer = await actions.createCustomer({ secretKey, email: 'ana@x.test', name: 'Ana', metadata: '{"crmId": "42"}' });

  const [call] = fetchMock.calls;
  assert.equal(call.url.pathname, '/v1/customers');
  assert.equal(call.headers.authorization, 'Bearer sk_test_123');
  assert.equal(call.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.ok(call.headers['idempotency-key']);
  const body = form(call);
  assert.equal(body.get('email'), 'ana@x.test');
  assert.equal(body.get('metadata[crmId]'), '42');
  assert.equal(body.has('phone'), false);
  assert.equal(customer.url, 'https://dashboard.stripe.com/test/customers/cus_1');
});

test('a publishable key is refused before any request', async () => {
  await assert.rejects(actions.createCustomer({ secretKey: 'pk_test_1', email: 'a@x' }), /must be a secret or restricted key/);
});

test('searchCustomers quotes values and pages search results with next_page', async () => {
  let n = 0;
  fetchMock = mockFetch((call) => {
    n += 1;
    const limit = Number(call.url.searchParams.get('limit'));
    return { json: { data: Array.from({ length: limit }, (_, i) => ({ id: `cus_${n}_${i}`, currency: 'usd' })), has_more: true, next_page: `page${n}` } };
  });
  const found = await actions.searchCustomers({ secretKey, email: 'a"b@x.test', maxResults: 150 });
  assert.equal(found.length, 150);
  assert.equal(fetchMock.calls[0].url.pathname, '/v1/customers/search');
  assert.equal(fetchMock.calls[0].url.searchParams.get('query'), 'email:"a\\"b@x.test"');
  assert.equal(fetchMock.calls[1].url.searchParams.get('page'), 'page1');
  assert.equal(fetchMock.calls[1].url.searchParams.get('limit'), '50');
});

test('createPaymentLink creates a price from name + amount in cents, then the link', async () => {
  fetchMock = mockFetch((call) =>
    call.url.pathname === '/v1/prices' ? { json: { id: 'price_1' } } : { json: { id: 'plink_1', url: 'https://buy.stripe.com/x', active: true } }
  );
  const link = await actions.createPaymentLink({ secretKey, productName: 'Consult', amount: 19.99, currency: 'EUR', interval: 'month', adjustableQuantity: true });
  const price = form(fetchMock.calls[0]);
  assert.equal(price.get('unit_amount'), '1999');
  assert.equal(price.get('currency'), 'eur');
  assert.equal(price.get('product_data[name]'), 'Consult');
  assert.equal(price.get('recurring[interval]'), 'month');
  const body = form(fetchMock.calls[1]);
  assert.equal(body.get('line_items[0][price]'), 'price_1');
  assert.equal(body.get('line_items[0][quantity]'), '1');
  assert.equal(body.get('line_items[0][adjustable_quantity][enabled]'), 'true');
  assert.equal(link.url, 'https://buy.stripe.com/x');
});

test('zero-decimal currencies are not multiplied', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname === '/v1/prices' ? { json: { id: 'p' } } : { json: { id: 'plink', url: 'u' } }));
  await actions.createPaymentLink({ secretKey, productName: 'x', amount: 500, currency: 'jpy' });
  assert.equal(form(fetchMock.calls[0]).get('unit_amount'), '500');
});

test('createInvoice finds the customer by email, adds lines, and finalizes when asked', async () => {
  fetchMock = mockFetch((call) => {
    const p = call.url.pathname;
    if (p === '/v1/customers') return { json: { data: [{ id: 'cus_9' }] } };
    if (p === '/v1/invoices') return { json: { id: 'in_1', status: 'draft' } };
    if (p === '/v1/invoiceitems') return { json: { id: 'ii' } };
    return { json: { id: 'in_1', status: 'open', currency: 'usd', total: 74000, amount_due: 74000, amount_paid: 0, hosted_invoice_url: 'https://invoice.stripe.com/i/x' } };
  });

  const invoice = await actions.createInvoice({
    secretKey,
    customer: 'ana@x.test',
    items: [{ description: 'Design', amount: 500 }, { description: 'Hosting', amount: 20, quantity: 12 }],
    finalize: 'finalize',
  });

  const paths = fetchMock.calls.map((c) => `${c.method} ${c.url.pathname}`);
  assert.deepEqual(paths, ['GET /v1/customers', 'POST /v1/invoices', 'POST /v1/invoiceitems', 'POST /v1/invoiceitems', 'POST /v1/invoices/in_1/finalize']);
  const create = form(fetchMock.calls[1]);
  assert.equal(create.get('collection_method'), 'send_invoice');
  assert.equal(create.get('pending_invoice_items_behavior'), 'exclude');
  const hosting = form(fetchMock.calls[3]);
  assert.equal(hosting.get('invoice'), 'in_1');
  assert.equal(hosting.get('unit_amount_decimal'), '2000');
  assert.equal(hosting.get('quantity'), '12');
  assert.equal(invoice.total, 740);
  assert.equal(invoice.hostedUrl, 'https://invoice.stripe.com/i/x');
});

test('createInvoice never sends unless asked', async () => {
  fetchMock = mockFetch((call) => (call.url.pathname === '/v1/invoices' ? { json: { id: 'in_1' } } : { json: { id: 'in_1', status: 'draft', currency: 'usd' } }));
  await actions.createInvoice({ secretKey, customer: 'cus_1', items: { description: 'A', amount: 1 } });
  assert.ok(!fetchMock.calls.some((c) => /finalize|send/.test(c.url.pathname)));
});

test('createRefund converts a partial amount using the payment\'s currency', async () => {
  fetchMock = mockFetch((call) =>
    call.method === 'GET'
      ? { json: { id: 'pi_1', currency: 'eur' } }
      : { json: { id: 're_1', status: 'succeeded', amount: 1050, currency: 'eur', payment_intent: 'pi_1', created: 1761400000 } }
  );
  const refund = await actions.createRefund({ secretKey, payment: 'pi_1', amount: 10.5, reason: 'requested_by_customer' });
  const body = form(fetchMock.calls[1]);
  assert.equal(body.get('payment_intent'), 'pi_1');
  assert.equal(body.get('amount'), '1050');
  assert.equal(body.get('reason'), 'requested_by_customer');
  assert.equal(refund.amount, 10.5);
});

test('listPayments filters by created range and status', async () => {
  fetchMock = mockFetch(() => ({
    json: { data: [{ id: 'pi_1', amount: 500, currency: 'usd', status: 'succeeded' }, { id: 'pi_2', amount: 100, currency: 'usd', status: 'canceled' }], has_more: false },
  }));
  const payments = await actions.listPayments({ secretKey, after: '2026-10-01T00:00:00Z', status: 'succeeded' });
  assert.equal(fetchMock.calls[0].url.searchParams.get('created[gte]'), String(Date.parse('2026-10-01T00:00:00Z') / 1000));
  assert.deepEqual(payments.map((p) => [p.id, p.amount]), [['pi_1', 5]]);
});

test('Stripe errors name the param', async () => {
  fetchMock = mockFetch(() => ({ status: 400, json: { error: { message: 'Invalid email address: x', param: 'email' } } }));
  await assert.rejects(actions.createCustomer({ secretKey, email: 'x' }), /Stripe API error: 400 .*Invalid email address: x \(param: email\)/);
});
