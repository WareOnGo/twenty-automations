import { MAX_SHEET_COLUMNS, MAX_SHEET_ROWS } from '../lib/sheet-export.js';

const API = 'https://sheets.googleapis.com/v4/spreadsheets/';
const MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const MAX_BATCH_BYTES = 1_000_000;

function validateTarget(config) {
  if (!/^[a-zA-Z0-9_-]{10,200}$/.test(config.spreadsheetId ?? '') || !Number.isSafeInteger(config.sheetId) || config.sheetId < 0) {
    throw new Error('SHEETS_INVALID_TARGET');
  }
}

export function createGoogleSheetsClient({ fetchImpl = globalThis.fetch, getAccessToken,
  env = process.env, timeoutMs = 30_000 } = {}) {
  let auth;
  const token = getAccessToken ?? (async () => {
    if (!env.GOOGLE_APPLICATION_CREDENTIALS) throw new Error('SHEETS_CREDENTIALS_MISSING');
    const { GoogleAuth } = await import('google-auth-library');
    auth ??= new GoogleAuth({ keyFilename: env.GOOGLE_APPLICATION_CREDENTIALS,
      scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
    try { return await auth.getAccessToken(); }
    catch { throw new Error('SHEETS_AUTH_FAILED'); }
  });

  async function request(path, body) {
    const ac = new AbortController();
    let timer;
    const timeout = new Promise((resolve, reject) => {
      timer = setTimeout(() => { ac.abort(); reject(new Error('SHEETS_REQUEST_TIMEOUT')); }, timeoutMs);
    });
    const perform = async () => {
      const accessToken = await token();
      if (ac.signal.aborted) throw new Error('SHEETS_REQUEST_TIMEOUT');
      if (!accessToken) throw new Error('SHEETS_AUTH_FAILED');
      const response = await fetchImpl(new URL(API + path), {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: ac.signal,
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response.ok) throw new Error(`SHEETS_HTTP_${response.status}`);
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new Error('SHEETS_RESPONSE_TOO_LARGE'); }
        chunks.push(value);
      }
      try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { throw new Error('SHEETS_INVALID_RESPONSE'); }
    };
    try {
      return await Promise.race([perform(), timeout]);
    } catch (error) {
      if (/^SHEETS_[A-Z0-9_]+$/.test(error.message)) throw error;
      throw new Error('SHEETS_REQUEST_FAILED');
    } finally { clearTimeout(timer); }
  }

  return {
    async read(config) {
      validateTarget(config);
      const spreadsheet = await request(`${config.spreadsheetId}?fields=sheets.properties`);
      const properties = spreadsheet.sheets?.find(sheet => sheet.properties?.sheetId === config.sheetId)?.properties;
      const { rowCount, columnCount } = properties?.gridProperties ?? {};
      if (!properties || properties.sheetType !== 'GRID' || typeof properties.title !== 'string' ||
          !Number.isSafeInteger(rowCount) || rowCount < 1 || !Number.isSafeInteger(columnCount) || columnCount < 1) {
        throw new Error('SHEETS_TAB_UNAVAILABLE');
      }
      if (rowCount > MAX_SHEET_ROWS || columnCount > MAX_SHEET_COLUMNS) throw new Error('SHEETS_GRID_LIMIT');
      // Read by immutable ID too: a rename/replacement between requests must not
      // make us plan destructive updates from a different tab's values.
      const gridRange = { sheetId: config.sheetId, startRowIndex: 0, endRowIndex: rowCount,
        startColumnIndex: 0, endColumnIndex: columnCount };
      const response = await request(`${config.spreadsheetId}/values:batchGetByDataFilter`, {
        dataFilters: [{ gridRange }], majorDimension: 'ROWS', valueRenderOption: 'UNFORMATTED_VALUE',
      });
      const match = response.valueRanges?.[0];
      const values = match?.valueRange;
      // Google's response omits default zero-valued protobuf fields, including
      // sheetId=0. Accept that encoding only for zeros we actually requested.
      const matchesRange = filter => filter?.gridRange && Object.entries(gridRange)
        .every(([key, value]) => (filter.gridRange[key] === undefined && value === 0
          ? 0 : filter.gridRange[key]) === value);
      if (response.spreadsheetId !== config.spreadsheetId || response.valueRanges?.length !== 1 ||
          !Array.isArray(match?.dataFilters) || !match.dataFilters.some(matchesRange) ||
          typeof values?.range !== 'string' || (values.values !== undefined && !Array.isArray(values.values))) {
        throw new Error('SHEETS_INVALID_RESPONSE');
      }
      return { sheetId: config.sheetId, rowCount, columnCount, values: values.values ?? [] };
    },
    async write(config, requests, beforeBatch = async () => {}) {
      validateTarget(config);
      // Ordered batches may partially succeed. Never retry a mutation blindly:
      // the next cron rereads row IDs before planning updates/deletions again.
      const sizes = requests.map(operation => Buffer.byteLength(JSON.stringify(operation)) + 1);
      if (sizes.some(bytes => bytes > MAX_BATCH_BYTES - 20)) throw new Error('SHEETS_OPERATION_TOO_LARGE');
      let batch = [], size = 20;
      const flush = async () => {
        if (!batch.length) return;
        await beforeBatch();
        const response = await request(`${config.spreadsheetId}:batchUpdate`, { requests: batch });
        if (response.spreadsheetId !== config.spreadsheetId || !Array.isArray(response.replies) || response.replies.length !== batch.length) {
          throw new Error('SHEETS_INVALID_WRITE_RESPONSE');
        }
        batch = []; size = 20;
      };
      for (const [index, operation] of requests.entries()) {
        const bytes = sizes[index];
        if (batch.length >= 100 || size + bytes > MAX_BATCH_BYTES) await flush();
        batch.push(operation); size += bytes;
      }
      await flush();
    },
  };
}
