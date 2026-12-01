import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoogleSheetsClient } from '../src/services/google-sheets.client.js';

const config = { spreadsheetId: 'synthetic_spreadsheet', sheetId: 7 };
const json = body => new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
const metadata = { sheets: [{ properties: { sheetId: 7, title: "Partner's leads", sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26 } } }] };

test('sheet reads use numeric tab IDs even when the old name is reused during the read', async () => {
  const urls = [];
  const client = createGoogleSheetsClient({ getAccessToken: async () => 'synthetic-token', fetchImpl: async (url, init) => {
    urls.push(url); assert.equal(url.origin, 'https://sheets.googleapis.com');
    assert.equal(init.headers.Authorization, 'Bearer synthetic-token');
    assert.equal(init.redirect, 'error');
    if (urls.length === 1) return json(metadata);
    assert.equal(init.method, 'POST');
    const body = JSON.parse(init.body);
    assert.deepEqual(body.dataFilters, [{ gridRange: { sheetId: 7, startRowIndex: 0, endRowIndex: 1000,
      startColumnIndex: 0, endColumnIndex: 26 } }]);
    assert.equal(body.valueRenderOption, 'UNFORMATTED_VALUE');
    assert.equal(body.majorDimension, 'ROWS');
    return json({ spreadsheetId: config.spreadsheetId, valueRanges: [{ dataFilters: body.dataFilters,
      valueRange: { range: "'New tab name'!A1:Z1000", values: [['opportunityId', 'name']] } }] });
  } });
  const sheet = await client.read(config);
  assert.equal(sheet.sheetId, 7);
  assert.equal(urls[1].pathname, '/v4/spreadsheets/synthetic_spreadsheet/values:batchGetByDataFilter');
  assert.deepEqual(sheet.values, [['opportunityId', 'name']]);
});

test('missing or mismatched numeric range responses fail closed', async () => {
  for (const response of [{ spreadsheetId: config.spreadsheetId, valueRanges: [] },
    { spreadsheetId: 'wrong_sheet', valueRanges: [] },
    { spreadsheetId: config.spreadsheetId, valueRanges: [{ dataFilters: [{ gridRange: { sheetId: 99 } }],
      valueRange: { range: 'Other!A1:Z1000', values: [] } }] },
    { spreadsheetId: config.spreadsheetId, valueRanges: [{ dataFilters: [{ gridRange: { endRowIndex: 1000, endColumnIndex: 26 } }],
      valueRange: { range: 'Other!A1:Z1000' } }] }]) {
    let calls = 0;
    const client = createGoogleSheetsClient({ getAccessToken: async () => 'synthetic',
      fetchImpl: async () => json(++calls === 1 ? metadata : response) });
    await assert.rejects(client.read(config), /^Error: SHEETS_INVALID_RESPONSE$/);
  }
});

test('empty first tabs accept the live API encoding with an omitted default sheetId=0', async () => {
  let calls = 0;
  const client = createGoogleSheetsClient({ getAccessToken: async () => 'synthetic', fetchImpl: async () =>
    json(++calls === 1 ? { sheets: [{ properties: { ...metadata.sheets[0].properties, sheetId: 0 } }] }
      : { spreadsheetId: config.spreadsheetId, valueRanges: [{
        dataFilters: [{ gridRange: { endRowIndex: 1000, endColumnIndex: 26 } }],
        valueRange: { range: 'Sheet1!A1:Z1000', majorDimension: 'ROWS' },
      }] }) });
  assert.deepEqual(await client.read({ ...config, sheetId: 0 }), {
    sheetId: 0, rowCount: 1000, columnCount: 26, values: [],
  });
});

test('writes batch operations in order, fence every batch and never automatically retry mutations', async () => {
  const sent = [], checks = [];
  const client = createGoogleSheetsClient({ getAccessToken: async () => 'synthetic-token', fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body); sent.push(body.requests);
    if (sent.length === 2) return new Response('private provider body', { status: 503 });
    return json({ spreadsheetId: config.spreadsheetId, replies: body.requests.map(() => ({})) });
  } });
  const operations = Array.from({ length: 205 }, (_, i) => ({ deleteDimension: { range: { sheetId: 7, dimension: 'ROWS', startIndex: 999 - i, endIndex: 1000 - i } } }));
  await assert.rejects(client.write(config, operations, async () => checks.push(true)), /^Error: SHEETS_HTTP_503$/);
  assert.equal(checks.length, 2);
  assert.deepEqual(sent[0], operations.slice(0, 100));
  assert.deepEqual(sent[1], operations.slice(100, 200));
});

test('no credentials and malformed, inaccessible or oversized sheets fail before writes', async () => {
  const disabledClient = createGoogleSheetsClient({ env: {}, fetchImpl: () => assert.fail('no network') });
  await assert.rejects(disabledClient.read(config), /SHEETS_CREDENTIALS_MISSING/);
  for (const body of [{}, { sheets: [] }, { sheets: [{ properties: { ...metadata.sheets[0].properties,
    gridProperties: { rowCount: 20001, columnCount: 26 } } }] }]) {
    const client = createGoogleSheetsClient({ getAccessToken: async () => 'synthetic', fetchImpl: async () => json(body) });
    await assert.rejects(client.read(config), /SHEETS_TAB_UNAVAILABLE|SHEETS_GRID_LIMIT/);
  }
});

test('provider and authentication failures do not expose credentials or provider bodies', async () => {
  const client = createGoogleSheetsClient({ getAccessToken: async () => 'secret', fetchImpl: async () => {
    throw new Error('private data and secret');
  } });
  await assert.rejects(client.read(config), /^Error: SHEETS_REQUEST_FAILED$/);
  const malformed = createGoogleSheetsClient({ getAccessToken: async () => 'secret', fetchImpl: async () => new Response('not json') });
  await assert.rejects(malformed.read(config), /^Error: SHEETS_INVALID_RESPONSE$/);
});

test('a success status without write acknowledgement is an error', async () => {
  const client = createGoogleSheetsClient({ getAccessToken: async () => 'secret', fetchImpl: async () => json({}) });
  await assert.rejects(client.write(config, [{ updateCells: {} }]), /SHEETS_INVALID_WRITE_RESPONSE/);
});

test('authentication and stalled response bodies are bounded by the request timeout', async () => {
  let releaseToken, fetches = 0;
  const client = createGoogleSheetsClient({ timeoutMs: 10,
    getAccessToken: () => new Promise(resolve => { releaseToken = resolve; }),
    fetchImpl: () => { fetches++; return json(metadata); } });
  await assert.rejects(client.read(config), /SHEETS_REQUEST_TIMEOUT/);
  releaseToken('late-token');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fetches, 0, 'timed-out auth must not start a late request');
  const stalled = createGoogleSheetsClient({ timeoutMs: 10, getAccessToken: async () => 'synthetic',
    fetchImpl: async (url, { signal }) => new Response(new ReadableStream({ start(controller) {
      signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
    } })) });
  await assert.rejects(stalled.read(config), /SHEETS_REQUEST_TIMEOUT|SHEETS_REQUEST_FAILED/);
});

test('invalid destinations and oversized operations are rejected before credentials or network calls', async () => {
  const client = createGoogleSheetsClient({ getAccessToken: () => assert.fail('no credential access'),
    fetchImpl: () => assert.fail('no network') });
  await assert.rejects(client.read({ ...config, spreadsheetId: 'https://unexpected.invalid' }), /SHEETS_INVALID_TARGET/);
  await assert.rejects(client.write(config, [{ updateCells: { value: 'x'.repeat(1_000_000) } }]), /SHEETS_OPERATION_TOO_LARGE/);
});
