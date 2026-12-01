import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.OPENAI_API_KEY = 'synthetic-only';
process.env.OPENAI_BASE_URL = 'https://openai.invalid/v1';
process.env.TWENTY_CRM_BASE_URL = 'https://twenty.invalid';
process.env.TWENTY_CRM_API_KEY = 'synthetic-only';
process.env.ASSIGNABLE_USERS = 'Alex';

const memberId = '00000000-0000-4000-8000-000000000001';
const partnerA = { label: 'Synthetic Partner A', value: 'SYNTHETIC_A' };
const partnerB = { label: 'Synthetic Partner B', value: 'SYNTHETIC_B' };
let options, sources, output, calls, metadataStatus, metadataError;
const json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
const originalFetch = globalThis.fetch;
// Stub both providers before importing the OpenAI client; no live API calls.
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  calls.push({ path: url.pathname, body: init.body ? JSON.parse(init.body) : null });
  if (url.hostname === 'twenty.invalid' && url.pathname === '/rest/metadata/objects') {
    if (metadataError) throw metadataError;
    if (metadataStatus !== 200) return new Response('private provider body', { status: metadataStatus });
    return json({ data: { objects: [{ namePlural: 'opportunities', isActive: true, fields: [
      { name: 'channelPartnerAssigned', type: 'MULTI_SELECT', isActive: true, options },
      { name: 'leadSource', type: 'SELECT', isActive: true, options: sources },
    ] }] }, pageInfo: { hasNextPage: false } });
  }
  if (url.hostname === 'openai.invalid' && url.pathname === '/v1/chat/completions') {
    return json({ choices: [{ message: { content: JSON.stringify(output) } }] });
  }
  if (url.hostname === 'twenty.invalid' && url.pathname === '/rest/workspaceMembers') {
    return json({ data: { workspaceMembers: [{ id: memberId, name: { firstName: 'Alex', lastName: 'Example' },
      deletedAt: null, updatedAt: '2026-12-01T00:00:00Z' }] }, pageInfo: { hasNextPage: false } });
  }
  if (url.hostname === 'twenty.invalid' && url.pathname === '/rest/opportunities' && init.method === 'POST') {
    return json({ data: { createOpportunity: { id: 'synthetic-opportunity' } } });
  }
  throw new Error('Unexpected request in RFQ test');
};
after(() => { globalThis.fetch = originalFetch; });
const { parseRfq } = await import('../src/services/rfq.service.js');
const { createOpportunityFromData } = await import('../src/services/twenty.service.js');
const { processRfq } = await import('../src/controllers/rfq.controller.js');

beforeEach(() => {
  options = [partnerA, partnerB];
  sources = [{ label: 'Broker', value: 'BROKER' }, { label: 'Synthetic Source', value: 'SYNTHETIC_SOURCE' }];
  output = { name: 'Synthetic RFQ', amount: { amountMicros: '0', currencyCode: 'INR' }, stage: 'RFQ_RECEIVED',
    leadSource: 'BROKER', duration: 'LONG_TERM', city: '', repeatCustomer: false, companyName: '',
    pocName: { firstName: '', lastName: '' }, pocPhoneNumber: { primaryPhoneNumber: '' }, budget: '',
    assignTo: [], channelPartnerAssigned: [] };
  calls = [];
  metadataStatus = 200;
  metadataError = null;
});

const modelSchema = () => calls.filter(call => call.path === '/v1/chat/completions').at(-1).body.response_format.json_schema.schema;

test('RFQ uses current option labels and enum values, then writes multiple partners separately from teammates', async () => {
  const rfq = 'Channel partners Synthetic Partner B and Synthetic Partner A. Assign to Alex.';
  output.channelPartnerAssigned = [partnerB.value, partnerA.value, partnerB.value];
  output.assignTo = ['alex'];
  const parsed = await parseRfq(rfq);
  assert.deepEqual(modelSchema().properties.channelPartnerAssigned.items.enum, options.map(option => option.value));
  assert.ok(modelSchema().properties.channelPartnerAssigned.description.includes(JSON.stringify(options)));
  assert.ok(modelSchema().required.includes('channelPartnerAssigned'));
  assert.deepEqual(parsed.channelPartnerAssigned, [partnerB.value, partnerA.value]);
  assert.equal(parsed.primaryAssigneeUserId, memberId);
  assert.equal(parsed.secondaryAssigneeUserId, null);
  assert.equal(parsed.description, rfq);
  assert.deepEqual(parsed.repeatClient, ['NO']);
  assert.ok(!Object.hasOwn(parsed, 'amount'));
  await createOpportunityFromData(parsed);
  assert.deepEqual(calls.at(-1).body.channelPartnerAssigned, [partnerB.value, partnerA.value]);
  assert.equal(calls.at(-1).body.primaryAssigneeUserId, memberId);
});

test('successive RFQs see newly added/renamed partners and reject removed values without a restart', async () => {
  options = [partnerA];
  output.channelPartnerAssigned = [partnerA.value];
  await parseRfq('Synthetic first request');
  options = [{ ...partnerB, label: 'Renamed Synthetic Partner' }];
  output.channelPartnerAssigned = [partnerB.value];
  const parsed = await parseRfq('Synthetic second request');
  assert.deepEqual(parsed.channelPartnerAssigned, [partnerB.value]);
  assert.deepEqual(modelSchema().properties.channelPartnerAssigned.items.enum, [partnerB.value]);
  assert.ok(modelSchema().properties.channelPartnerAssigned.description.includes('Renamed Synthetic Partner'));
  output.channelPartnerAssigned = [partnerA.value];
  await assert.rejects(parseRfq('Synthetic stale output'), /INVALID_CRM_CHANNEL_PARTNERS/);
  assert.equal(calls.filter(call => call.path === '/rest/metadata/objects').length, 3);
  assert.equal(calls.filter(call => call.path === '/rest/opportunities').length, 0);
});

test('RFQs without partner selections omit the field and do not assign teammates', async () => {
  const parsed = await parseRfq('Need warehouse space.');
  assert.ok(!Object.hasOwn(parsed, 'channelPartnerAssigned'));
  assert.equal(parsed.primaryAssigneeUserId, null);
  assert.equal(parsed.secondaryAssigneeUserId, null);
  assert.ok(!calls.some(call => call.path === '/rest/workspaceMembers'));
});

test('an empty live option list accepts only no assignment and never sends an empty enum', async () => {
  options = [];
  const parsed = await parseRfq('Need warehouse space.');
  assert.ok(!Object.hasOwn(parsed, 'channelPartnerAssigned'));
  assert.ok(!Object.hasOwn(modelSchema().properties.channelPartnerAssigned.items, 'enum'));
  output.channelPartnerAssigned = [partnerA.value];
  await assert.rejects(parseRfq('Synthetic invalid selection'), /INVALID_CRM_CHANNEL_PARTNERS/);
});

test('unknown values, display labels, and malformed selections are rejected before a CRM write', async () => {
  for (const selection of [['UNKNOWN_SYNTHETIC'], [partnerA.label], [null], [42], partnerA.value, null, undefined]) {
    output.channelPartnerAssigned = selection;
    await assert.rejects(parseRfq('Synthetic invalid selection'), /INVALID_CRM_CHANNEL_PARTNERS/);
  }
  assert.ok(!calls.some(call => call.path === '/rest/opportunities'));
});

test('metadata unavailability stops RFQ generation with no cached roster or CRM write', async () => {
  await parseRfq('Synthetic successful request');
  calls = [];
  metadataStatus = 503;
  await assert.rejects(parseRfq('Synthetic retry later'), /^Error: Twenty metadata: HTTP 503$/);
  assert.deepEqual(calls.map(call => call.path), ['/rest/metadata/objects']);
});

test('lead-source options also refresh from the same metadata request and reject removed values', async () => {
  await parseRfq('Synthetic first source');
  assert.deepEqual(modelSchema().properties.leadSource.enum, ['BROKER', 'SYNTHETIC_SOURCE', '']);
  sources = [{ label: 'Renamed source', value: 'NEW_SYNTHETIC_SOURCE' }];
  output.leadSource = 'NEW_SYNTHETIC_SOURCE';
  assert.equal((await parseRfq('Synthetic changed source')).leadSource, 'NEW_SYNTHETIC_SOURCE');
  output.leadSource = 'BROKER';
  await assert.rejects(parseRfq('Synthetic retired source'), /INVALID_CRM_LEAD_SOURCE/);
  sources = []; output.leadSource = '';
  assert.ok(!Object.hasOwn(await parseRfq('No source fits'), 'leadSource'));
  assert.deepEqual(modelSchema().properties.leadSource.enum, ['']);
});

test('RFQ errors never echo provider credentials or customer data in logs or HTTP responses', async () => {
  metadataError = Object.assign(new Error('synthetic-private-token'), {
    status: 400, body: { customer: 'synthetic-private-customer' },
  });
  const logs = [], previous = console.error;
  let status, body;
  console.error = value => logs.push(value);
  try {
    await processRfq({ body: { rfq: 'Synthetic failed RFQ' } }, {
      status: value => { status = value; return { json: value => { body = value; } }; },
    });
  } finally { console.error = previous; }
  assert.equal(status, 400);
  assert.deepEqual(body, { error: 'RFQ request failed' });
  assert.deepEqual(logs, ['[rfq] create failed: status=400']);
});
