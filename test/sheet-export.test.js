import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { migrateSheetExports } from '../scripts/migrate-sheet-exports.js';
import { createSheetExportRepository } from '../src/services/sheet-export.repository.js';
import { createSheetExportEngine } from '../src/services/sheet-export-engine.js';
import { planSheetUpdate, sheetDataset, validateSheetExport } from '../src/lib/sheet-export.js';

function adapter(pg) {
  const query = (strings, values) => pg.query(strings.reduce((sql, part, i) => sql + (i ? '$' + i : '') + part, ''),
    values.map(value => value instanceof Date ? value.toISOString() : value));
  return {
    $queryRaw: async (strings, ...values) => (await query(strings, values)).rows,
    $executeRaw: async (strings, ...values) => (await query(strings, values)).affectedRows,
    $executeRawUnsafe: async sql => (await pg.query(sql)).affectedRows,
    $transaction: fn => pg.transaction(tx => fn(adapter(tx))),
  };
}
let pg, db, repository, now;
const partnerConfig = (extra = {}) => ({ id: 'partner-export', enabled: true, spreadsheetId: 'synthetic_spreadsheet', sheetId: 0,
  columns: ['opportunityId', 'name', 'stage'],
  filters: [{ field: 'channelPartnerAssigned', op: 'containsAny', value: ['SYNTHETIC_PARTNER'] }], ...extra });
const adsConfig = (extra = {}) => partnerConfig({ id: 'ads-export', spreadsheetId: 'synthetic_ads_sheet',
  filters: [{ field: 'leadSource', op: 'eq', value: 'WEBSITE_GOOGLE_ADS' }], ...extra });

before(async () => {
  pg = new PGlite(); db = adapter(pg);
  await pg.exec(await readFile(new URL('../scripts/fixtures/reminder-dry-run-schema.sql', import.meta.url), 'utf8'));
  await migrateSheetExports(db);
  repository = createSheetExportRepository(db);
});
after(async () => { await pg?.close(); });
beforeEach(async () => {
  now = new Date();
  await pg.exec('TRUNCATE opportunities,sync_checkpoints,crm_sheet_exports');
  await pg.query("INSERT INTO sync_checkpoints(object,last_run_status,last_run_at) VALUES ('opportunities','ok',$1)", [now.toISOString()]);
});
async function insert(id, extra = {}, deletedAt = null) {
  const data = { id, name: `Synthetic ${id}`, stage: 'NEW_LEAD', updatedAt: now.toISOString(),
    channelPartnerAssigned: [], leadSource: 'SYNTHETIC_OTHER', secretField: 'must not be exported', ...extra };
  await pg.query('INSERT INTO opportunities(opportunity_id,data,last_polled_at,deleted_at) VALUES($1,$2,$3,$4)',
    [id, JSON.stringify(data), now.toISOString(), deletedAt]);
}
function apply(sheet, requests) {
  for (const request of requests) {
    if (request.updateSheetProperties) Object.assign(sheet, request.updateSheetProperties.properties.gridProperties);
    else if (request.updateCells) {
      const { range, rows } = request.updateCells;
      assert.equal(rows.length, range.endRowIndex - range.startRowIndex);
      for (const [i, row] of rows.entries()) {
        assert.equal(row.values.length, range.endColumnIndex - range.startColumnIndex);
        const target = sheet.values[range.startRowIndex + i] ??= [];
        row.values.forEach((cell, j) => {
          assert.deepEqual(Object.keys(cell.userEnteredValue), ['stringValue']);
          target[j] = cell.userEnteredValue.stringValue;
        });
      }
    } else if (request.deleteDimension) {
      const { startIndex, endIndex } = request.deleteDimension.range;
      sheet.values.splice(startIndex, endIndex - startIndex);
      sheet.rowCount -= endIndex - startIndex;
    } else assert.fail('Unexpected Sheets operation');
  }
}
function transport() {
  const f = { sheets: new Map(), reads: [], writes: [], fail: new Set(), loseReply: false };
  f.client = {
    read: async config => {
      f.reads.push(config.id);
      if (f.fail.has(config.id)) throw new Error('SHEETS_HTTP_403');
      if (!f.sheets.has(config.id)) f.sheets.set(config.id, { sheetId: config.sheetId, rowCount: 100, columnCount: 26, values: [] });
      return structuredClone(f.sheets.get(config.id));
    },
    write: async (config, requests, beforeBatch) => {
      if (!requests.length) return;
      await beforeBatch();
      f.writes.push({ id: config.id, requests: structuredClone(requests) });
      apply(f.sheets.get(config.id), requests);
      if (f.loseReply) { f.loseReply = false; throw new Error('SHEETS_REQUEST_FAILED'); }
    },
  };
  f.run = () => createSheetExportEngine({ repository, sheets: f.client, enabled: true, clock: () => now })();
  return f;
}

test('export configuration migration is idempotent and private', async () => {
  assert.deepEqual(await migrateSheetExports(db), { alreadyApplied: true });
  const { rows } = await pg.query("SELECT relrowsecurity FROM pg_class WHERE relname='crm_sheet_exports'");
  assert.deepEqual(rows, [{ relrowsecurity: true }]);
  for (const role of ['anon', 'authenticated', 'service_role']) {
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
      const { rows } = await pg.query("SELECT has_table_privilege($1,'public.crm_sheet_exports',$2) AS exposed", [role, privilege]);
      assert.deepEqual(rows, [{ exposed: false }]);
    }
  }
  await repository.saveConfiguration(partnerConfig());
  await assert.rejects(repository.saveConfiguration(adsConfig({ spreadsheetId: 'synthetic_spreadsheet' })), /duplicate key/);
  await pg.exec("COMMENT ON TABLE crm_sheet_exports IS 'unrecognized'");
  await assert.rejects(migrateSheetExports(db), /UNRECOGNIZED/);
  await pg.exec("COMMENT ON TABLE crm_sheet_exports IS 'wareongo.crm-sheet-exports.v1: test'");
});

test('one SQL source supports partner membership, lead-source filters, conjunctions and exact values', async () => {
  await insert('a', { channelPartnerAssigned: ['OTHER', 'SYNTHETIC_PARTNER'] });
  await insert('b', { leadSource: 'WEBSITE_GOOGLE_ADS' });
  await insert('c', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'], leadSource: 'WEBSITE_GOOGLE_ADS', stage: 'FOLLOW_UP' });
  await insert('d', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'], deletedAt: now.toISOString() });
  await insert('e', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'] }, now.toISOString());
  await insert('f', { channelPartnerAssigned: 'SYNTHETIC_PARTNER' });
  await insert('g', { channelPartnerAssigned: ['synthetic_partner'] });
  const partner = await repository.snapshot(partnerConfig(), now);
  assert.deepEqual(partner.records.map(row => row.id), ['a', 'c']);
  assert.deepEqual(Object.keys(partner.records[0].data).sort(), ['name', 'opportunityId', 'stage']);
  assert.deepEqual((await repository.snapshot(adsConfig(), now)).records.map(row => row.id), ['b', 'c']);
  const combined = partnerConfig({ filters: [...partnerConfig().filters, { field: 'stage', op: 'in', value: ['FOLLOW_UP'] }] });
  assert.deepEqual((await repository.snapshot(combined, now)).records.map(row => row.id), ['c']);
  assert.deepEqual((await repository.snapshot(partnerConfig({ filters: [{ field: 'opportunityId', op: 'eq', value: "x' OR 1=1 --" }] }), now)).records, []);
});

test('preview uses a flat versioned projection without a destination, credentials, writes or live CRM calls', async () => {
  await insert('a', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'], name: '=1+2',
    pocName: { firstName: 'Test', lastName: 'Contact' }, pocPhoneNumber: { primaryPhoneCallingCode: '+91', primaryPhoneNumber: '0012345' },
    requirementInSft: 1000 });
  const config = partnerConfig({ enabled: false, spreadsheetId: null, sheetId: null,
    columns: ['opportunityId', 'name', 'pocName', 'pocPhoneNumber', 'requirementInSft', 'channelPartnerAssigned'] });
  const result = sheetDataset(config, await repository.snapshot(config, now));
  assert.deepEqual(result.rows, [['a', '=1+2', 'Test Contact', '+91 0012345', '1000', 'SYNTHETIC_PARTNER']]);
  assert.equal(result.version, 1);
  assert.equal(result.source.syncedAt, now.toISOString());
  assert.equal((await pg.query('SELECT count(*)::int AS count FROM crm_sheet_exports')).rows[0].count, 0);
  assert.equal((await pg.query('SELECT count(*)::int AS count FROM sync_checkpoints')).rows[0].count, 1);
});

test('one publisher applies independent subscriber filters and columns, including literal multiline descriptions', async () => {
  await repository.saveConfiguration(partnerConfig({ columns: ['opportunityId', 'channelPartnerAssigned', 'description'] }));
  await repository.saveConfiguration(adsConfig({ columns: ['opportunityId', 'leadSource', 'name', 'description'] }));
  const description = '=1+2\nSynthetic warehouse brief, with "quoted" details.';
  await insert('both', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'], leadSource: 'WEBSITE_GOOGLE_ADS', description });
  await insert('partner-only', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'], description: null });
  await insert('ads-only', { leadSource: 'WEBSITE_GOOGLE_ADS', description: 'Synthetic ads brief' });
  const f = transport();
  assert.equal((await f.run()).status, 'ok');
  const partnerSheet = f.sheets.get('partner-export');
  const adsSheet = f.sheets.get('ads-export');
  assert.deepEqual(partnerSheet.values, [['opportunityId', 'channelPartnerAssigned', 'description'],
    ['both', 'SYNTHETIC_PARTNER', description], ['partner-only', 'SYNTHETIC_PARTNER', '']]);
  assert.deepEqual(adsSheet.values, [['opportunityId', 'leadSource', 'name', 'description'],
    ['ads-only', 'WEBSITE_GOOGLE_ADS', 'Synthetic ads-only', 'Synthetic ads brief'],
    ['both', 'WEBSITE_GOOGLE_ADS', 'Synthetic both', description]]);
  await pg.query("UPDATE opportunities SET data=data||$1::jsonb WHERE opportunity_id='both'",
    [JSON.stringify({ channelPartnerAssigned: [], description: 'Updated\nfrom the mirror' })]);
  assert.equal((await f.run()).status, 'ok');
  assert.deepEqual(partnerSheet.values.slice(1), [['partner-only', 'SYNTHETIC_PARTNER', '']]);
  assert.deepEqual(adsSheet.values[2], ['both', 'WEBSITE_GOOGLE_ADS', 'Synthetic both', 'Updated\nfrom the mirror']);
});

test('repeat pushes converge by ID, preserve manual columns, and remove leads that stop matching', async () => {
  await repository.saveConfiguration(partnerConfig());
  await insert('a', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'] });
  await insert('b', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'] });
  const f = transport();
  assert.equal((await f.run()).status, 'ok');
  assert.equal(f.writes.length, 1);
  assert.equal((await f.run()).exports[0].updated, 0);
  assert.equal(f.writes.length, 1, 'unchanged exports do not write');
  const sheet = f.sheets.get('partner-export');
  sheet.values[0].push('Manual notes'); sheet.values[2].push('Keep this note');
  // Human sorting between runs is respected: rows are located again by ID.
  [sheet.values[1], sheet.values[2]] = [sheet.values[2], sheet.values[1]];
  await pg.query("UPDATE opportunities SET data=jsonb_set(data,'{channelPartnerAssigned}','[]') WHERE opportunity_id='a'");
  await pg.query("UPDATE opportunities SET data=jsonb_set(data,'{name}','\"Updated B\"') WHERE opportunity_id='b'");
  await insert('c', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'] });
  const result = await f.run();
  assert.deepEqual(result.exports[0], { id: 'partner-export', status: 'ok', matched: 2, added: 1, updated: 1, removed: 1 });
  assert.deepEqual(sheet.values, [['opportunityId', 'name', 'stage', 'Manual notes'],
    ['b', 'Updated B', 'NEW_LEAD', 'Keep this note'], ['c', 'Synthetic c', 'NEW_LEAD']]);
  await pg.exec("UPDATE opportunities SET deleted_at=now()");
  assert.equal((await f.run()).exports[0].removed, 2);
  assert.deepEqual(sheet.values, [['opportunityId', 'name', 'stage', 'Manual notes']]);
});

test('subscriber display rules redact only selected descriptions, use native click IDs and flatten external contacts', async () => {
  const description = 'Warehouse brief\r\n  GOOGLE CLICK ID: synthetic-embedded-click\r\nKeep this detail';
  await insert('lead', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'], leadSource: 'WEBSITE_GOOGLE_ADS',
    description, gclidGoogleAds: 'synthetic-native-click', createdAt: '2026-12-01T20:50:00Z', updatedAt: null,
    pocName: { firstName: 'External', lastName: 'Contact' },
    pocPhoneNumber: { primaryPhoneCallingCode: '+91', primaryPhoneNumber: '+910012345' },
    companyEmail: { primaryEmail: 'external@example.invalid', additionalEmails: ['not-selected@example.invalid'] } });
  const columns = ['opportunityId', { field: 'createdAt', format: 'datetime', timeZone: 'Asia/Kolkata' },
    { field: 'updatedAt', format: 'datetime', timeZone: 'Asia/Kolkata' }, 'pocName', 'pocPhoneNumber', 'companyEmail'];
  const partner = validateSheetExport(partnerConfig({ columns: [...columns,
    { field: 'description', excludeLinePrefixes: ['Google click ID:'] }] }));
  const snapshot = await repository.snapshot(partner, now);
  assert.equal(snapshot.records[0].data.description, description, 'mirror text stays intact');
  const external = sheetDataset(partner, snapshot);
  assert.deepEqual(external.columns, ['opportunityId', 'createdAt', 'updatedAt', 'pocName', 'pocPhoneNumber', 'companyEmail', 'description']);
  assert.deepEqual(external.rows[0], ['lead', '02 Dec 2026, 02:20 IST', '', 'External Contact', '+910012345',
    'external@example.invalid', 'Warehouse brief\nKeep this detail']);
  const ads = validateSheetExport(adsConfig({ columns: ['opportunityId', 'gclid', 'description'],
    filters: [{ field: 'gclid', op: 'eq', value: 'synthetic-native-click' }] }));
  const adsSnapshot = await repository.snapshot(ads, now);
  assert.deepEqual(Object.keys(adsSnapshot.records[0].data).sort(), ['description', 'gclidGoogleAds', 'opportunityId']);
  assert.deepEqual(sheetDataset(ads, adsSnapshot).rows, [['lead', 'synthetic-native-click', description]]);
  await repository.saveConfiguration(partner); await repository.saveConfiguration(ads);
  const f = transport();
  assert.equal((await f.run()).status, 'ok');
  assert.deepEqual(f.sheets.get('partner-export').values, [external.columns, ...external.rows]);
  assert.equal((await f.run()).exports.every(result => result.added === 0 && result.updated === 0), true);
});

test('invalid display options and invalid formatted dates fail before publishing', () => {
  for (const column of [
    { field: 'description', format: 'datetime' },
    { field: 'createdAt', format: 'datetime', timeZone: 'not-a-time-zone' },
    { field: 'createdAt', timeZone: 'Asia/Kolkata' },
    { field: 'description', excludeLinePrefixes: [''] },
    { field: 'description', excludeLinePrefixes: ['line\nbreak'] },
    { field: 'name', excludeLinePrefixes: ['prefix'] },
    { field: 'name', arbitrary: true },
  ]) assert.throws(() => validateSheetExport(partnerConfig({ columns: ['opportunityId', column] })), /INVALID_EXPORT_/);
  assert.throws(() => validateSheetExport(partnerConfig({ columns: ['opportunityId', 'description', { field: 'description' }] })), /INVALID_EXPORT_COLUMNS/);
  const config = validateSheetExport(partnerConfig({ columns: ['opportunityId', { field: 'createdAt', format: 'datetime' }] }));
  assert.throws(() => sheetDataset(config, { syncedAt: now, records: [{ id: 'lead', data: { createdAt: 'bad-date' } }] }), /UNSUPPORTED_EXPORT_DATE/);
});

test('an accepted write with a lost response is reconciled next run without duplicate rows', async () => {
  await repository.saveConfiguration(partnerConfig());
  await insert('a', { channelPartnerAssigned: ['SYNTHETIC_PARTNER'] });
  const f = transport(); f.loseReply = true;
  assert.equal((await f.run()).status, 'partial');
  assert.equal(f.sheets.get('partner-export').values.length, 2);
  const checkpoint = async () => (await pg.query("SELECT * FROM sync_checkpoints WHERE object='sheet-export:partner-export'")).rows[0];
  assert.equal((await checkpoint()).last_updated_at, null);
  assert.equal((await f.run()).status, 'ok');
  assert.equal(f.writes.length, 1);
  assert.equal((await checkpoint()).last_run_status, 'ok');
});

test('a failed destination does not block other exports or change the CRM checkpoint', async () => {
  await repository.saveConfiguration(partnerConfig()); await repository.saveConfiguration(adsConfig());
  await insert('a', { leadSource: 'WEBSITE_GOOGLE_ADS' });
  const f = transport(); f.fail.add('ads-export');
  const result = await f.run();
  assert.equal(result.status, 'partial');
  assert.equal(result.exports.find(row => row.id === 'partner-export').status, 'ok');
  assert.equal((await pg.query("SELECT last_run_status FROM sync_checkpoints WHERE object='opportunities'")).rows[0].last_run_status, 'ok');
});

test('failed, stale, future or currently syncing source prevents sheet reads and destructive writes', async () => {
  await repository.saveConfiguration(partnerConfig());
  const f = transport();
  for (const [status, time] of [['error', now], ['ok', new Date(+now - 21 * 60_000)], ['ok', new Date(+now + 1000)]]) {
    await pg.query("UPDATE sync_checkpoints SET last_run_status=$1,last_run_at=$2 WHERE object='opportunities'", [status, time.toISOString()]);
    assert.equal((await f.run()).exports[0].error, 'EXPORT_SOURCE_UNAVAILABLE');
  }
  await pg.query("UPDATE sync_checkpoints SET last_run_status='ok',last_run_at=$1 WHERE object='opportunities'", [now.toISOString()]);
  await pg.query("INSERT INTO sync_checkpoints(object,last_run_status,last_run_at) VALUES('__sync_lock__','locked',$1)", [now.toISOString()]);
  assert.equal((await f.run()).status, 'partial');
  assert.equal(f.reads.length, 0);
  assert.equal(f.writes.length, 0);
});

test('lease fencing prevents overlap and an expired worker cannot renew or release its replacement', async () => {
  assert.equal(await repository.claim('first'), true);
  assert.equal(await repository.claim('second'), false);
  assert.deepEqual(await transport().run(), { status: 'skipped', reason: 'locked' });
  await pg.exec("UPDATE sync_checkpoints SET last_run_at=now()-interval '6 minutes' WHERE object='__sheet_export_lock__'");
  assert.equal(await repository.claim('second'), true);
  await assert.rejects(repository.renew('first'), /LEASE_LOST/);
  await repository.release('first');
  assert.equal(await repository.claim('third'), false);
  await repository.release('second');
  assert.equal(await repository.claim('third'), true);
});

test('disabled exports perform no database, credential or network operations', async () => {
  const poison = new Proxy({}, { get() { throw new Error('must not access dependencies'); } });
  assert.deepEqual(await createSheetExportEngine({ enabled: false, repository: poison, sheets: poison })(), { status: 'disabled' });
});

test('a destination that exhausts the cycle budget yields to unattempted exports next tick', async () => {
  await repository.saveConfiguration(adsConfig()); await repository.saveConfiguration(partnerConfig());
  const f = transport();
  const read = f.client.read;
  f.client.read = async config => { const sheet = await read(config); now = new Date(+now + 121_000); return sheet; };
  const result = await f.run();
  assert.equal(result.status, 'partial');
  assert.equal(result.exports[0].error, 'EXPORT_TIME_BUDGET');
  assert.equal(f.writes.length, 0);
  assert.equal((await repository.configurations())[0].id, 'partner-export');
});

test('invalid filters fail closed and an export must explicitly select at least one condition', () => {
  for (const filters of [[], null, [{ field: 'typo', op: 'eq', value: 'x' }],
    [{ field: 'leadSource', op: 'unknown', value: 'x' }], [{ field: 'leadSource', op: 'in', value: [] }],
    [{ field: 'channelPartnerAssigned', op: 'eq', value: 'x' }],
    [{ field: 'channelPartnerAssigned', op: 'containsAny', value: [] }]]) {
    assert.throws(() => validateSheetExport(partnerConfig({ filters })), /INVALID_EXPORT_FILTER/);
  }
  assert.throws(() => validateSheetExport(partnerConfig({ columns: ['name'] })), /INVALID_EXPORT_COLUMNS/);
  assert.throws(() => validateSheetExport(partnerConfig({ spreadsheetId: null })), /SPREADSHEET_ID/);
});

test('unexpected headers, duplicate IDs and orphan manual rows prevent any planned writes', () => {
  const dataset = { columns: ['opportunityId', 'name'], rows: [['a', 'Current']] };
  for (const values of [[['Customer', 'Name'], ['a', 'Old']],
    [['opportunityId', 'name', 'companyEmail'], ['a', 'Old', 'previously-exported@example.invalid']],
    [['opportunityId', 'name'], ['a', 'One'], ['a', 'Two']],
    [['opportunityId', 'name'], ['', '', 'Orphan manual note']]]) {
    assert.throws(() => planSheetUpdate(dataset, { sheetId: 0, rowCount: 100, columnCount: 26, values }), /MISMATCH|ROW_ID/);
  }
});

test('row cap rejects an incomplete source instead of deleting records outside the cap', async () => {
  await pg.exec(`INSERT INTO opportunities(opportunity_id,data,last_polled_at)
    SELECT 'lead-'||i,'{"leadSource":"WEBSITE_GOOGLE_ADS"}'::jsonb,now() FROM generate_series(1,10001) AS i`);
  await assert.rejects(repository.snapshot(adsConfig(), now), /EXPORT_ROW_LIMIT/);
});

test('oversized SQL projections fail before any sheet reads or deletions', async () => {
  await repository.saveConfiguration(adsConfig());
  await pg.exec(`INSERT INTO opportunities(opportunity_id,data,last_polled_at)
    SELECT 'lead-'||i,jsonb_build_object('leadSource','WEBSITE_GOOGLE_ADS','name',repeat('x',30000)),now()
    FROM generate_series(1,300) AS i`);
  await assert.rejects(repository.snapshot(adsConfig(), now), /EXPORT_DATA_SIZE_LIMIT/);
  const f = transport();
  assert.equal((await f.run()).exports[0].error, 'EXPORT_DATA_SIZE_LIMIT');
  assert.equal(f.reads.length, 0);
  assert.equal(f.writes.length, 0);
});

test('cell limits also cover contact fields and arrays, and reject nested object arrays', () => {
  for (const [field, value, error] of [
    ['pocName', { firstName: 'x'.repeat(40001) }, /EXPORT_CELL_TOO_LARGE/],
    ['pocPhoneNumber', { primaryPhoneNumber: 'x'.repeat(40001) }, /EXPORT_CELL_TOO_LARGE/],
    ['channelPartnerAssigned', ['x'.repeat(40001)], /EXPORT_CELL_TOO_LARGE/],
    ['channelPartnerAssigned', [{ private: 'unexpected' }], /UNSUPPORTED_EXPORT_CELL/],
    ['companyEmail', { primaryEmail: 'x'.repeat(40001) }, /EXPORT_CELL_TOO_LARGE/],
    ['companyEmail', { primaryEmail: { unexpected: 'object' } }, /UNSUPPORTED_EXPORT_CELL/],
  ]) {
    assert.throws(() => sheetDataset({ columns: ['opportunityId', field] }, {
      syncedAt: now, records: [{ id: 'synthetic', data: { [field]: value } }],
    }), error);
  }
});
