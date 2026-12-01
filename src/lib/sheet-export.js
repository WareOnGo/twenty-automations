// The same flat, versioned format is used for previews and every sheet destination.
// Filter values and destination IDs are configuration data, never source constants.
export const EXPORT_FIELDS = Object.freeze([
  'opportunityId', 'name', 'description', 'stage', 'companyName', 'city', 'microMarket',
  'requirementInSft', 'budget', 'duration', 'priority', 'leadSource',
  'channelPartnerAssigned', 'pocName', 'pocPhoneNumber', 'companyEmail', 'gclid',
  'primaryAssigneeUserId', 'secondaryAssigneeUserId', 'ownerId', 'repeatClient',
  'industryVertical', 'occupancyTimeline', 'closeDate', 'lastContacted',
  'nextFollowUp', 'createdAt', 'updatedAt',
]);
export const DEFAULT_EXPORT_COLUMNS = Object.freeze([
  'opportunityId', 'name', 'stage', 'companyName', 'city', 'requirementInSft',
  'budget', 'leadSource', 'createdAt', 'updatedAt',
]);
export const MAX_EXPORT_ROWS = 10_000;
// Bound both the SQL projection before transfer and the rendered dataset in the
// same process as the CRM/reminder jobs on the 1 GB production host.
export const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
export const MAX_SHEET_ROWS = 20_000;
export const MAX_SHEET_COLUMNS = 200;
const arrays = new Set(['channelPartnerAssigned', 'repeatClient']);
const filterFields = new Set(EXPORT_FIELDS.filter(field => !['pocName', 'pocPhoneNumber', 'companyEmail'].includes(field)));
const dateFields = new Set(['createdAt', 'updatedAt', 'closeDate', 'lastContacted', 'nextFollowUp']);
const scalar = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 500;

export const columnField = column => typeof column === 'string' ? column : column?.field;
export const sourceField = field => field === 'gclid' ? 'gclidGoogleAds' : field;

export function validateSheetExport(input, { destinationRequired = true } = {}) {
  if (!input || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(input.id ?? '') ||
      (input.enabled !== undefined && typeof input.enabled !== 'boolean')) throw new Error('INVALID_SHEET_EXPORT');
  const columns = input.columns ?? [...DEFAULT_EXPORT_COLUMNS];
  if (!Array.isArray(columns) || columnField(columns[0]) !== 'opportunityId' ||
      columns.some(column => !EXPORT_FIELDS.includes(columnField(column))) ||
      new Set(columns.map(columnField)).size !== columns.length) {
    throw new Error('INVALID_EXPORT_COLUMNS');
  }
  for (const column of columns) {
    if (typeof column === 'string') continue;
    if (Object.keys(column).some(key => !['field', 'format', 'timeZone', 'excludeLinePrefixes'].includes(key))) {
      throw new Error('INVALID_EXPORT_COLUMN_OPTIONS');
    }
    if (column.format !== undefined && (column.format !== 'datetime' || !dateFields.has(column.field))) {
      throw new Error('INVALID_EXPORT_COLUMN_FORMAT');
    }
    if (column.timeZone !== undefined && (column.format !== 'datetime' ||
        typeof column.timeZone !== 'string' || column.timeZone.length > 100)) throw new Error('INVALID_EXPORT_TIME_ZONE');
    if (column.format === 'datetime') {
      try { new Intl.DateTimeFormat('en-IN', { timeZone: column.timeZone ?? 'UTC' }); }
      catch { throw new Error('INVALID_EXPORT_TIME_ZONE'); }
    }
    if (column.excludeLinePrefixes !== undefined && (column.field !== 'description' ||
        !Array.isArray(column.excludeLinePrefixes) || column.excludeLinePrefixes.length > 20 ||
        column.excludeLinePrefixes.some(prefix => !scalar(prefix) || prefix.length > 100 || /[\r\n]/.test(prefix)))) {
      throw new Error('INVALID_EXPORT_LINE_PREFIXES');
    }
  }
  const filters = input.filters;
  if (!Array.isArray(filters) || !filters.length || filters.length > 10) throw new Error('INVALID_EXPORT_FILTERS');
  for (const filter of filters) {
    if (!filter || Object.keys(filter).some(key => !['field', 'op', 'value'].includes(key)) ||
        !filterFields.has(filter.field)) throw new Error('INVALID_EXPORT_FILTER');
    if (arrays.has(filter.field)) {
      if (filter.op !== 'containsAny') throw new Error('INVALID_EXPORT_FILTER_OPERATOR');
    } else if (!['eq', 'in'].includes(filter.op)) throw new Error('INVALID_EXPORT_FILTER_OPERATOR');
    if (filter.op === 'eq' ? !scalar(filter.value) :
        !Array.isArray(filter.value) || !filter.value.length || filter.value.length > 50 || !filter.value.every(scalar)) {
      throw new Error('INVALID_EXPORT_FILTER_VALUE');
    }
  }
  const spreadsheetId = input.spreadsheetId ?? null;
  const sheetId = input.sheetId ?? null;
  if ((destinationRequired || spreadsheetId !== null) &&
      (typeof spreadsheetId !== 'string' || !/^[a-zA-Z0-9_-]{10,200}$/.test(spreadsheetId))) {
    throw new Error('INVALID_EXPORT_SPREADSHEET_ID');
  }
  if ((destinationRequired || sheetId !== null) && (!Number.isSafeInteger(sheetId) || sheetId < 0)) {
    throw new Error('INVALID_EXPORT_SHEET_ID');
  }
  return { id: input.id, enabled: input.enabled === true, spreadsheetId, sheetId, columns, filters };
}

function cell(field, value) {
  if (value === null || value === undefined) return '';
  let result;
  if (field === 'pocName' && typeof value === 'object') {
    result = [value.firstName, value.lastName].filter(v => typeof v === 'string' && v).join(' ');
  } else if (field === 'pocPhoneNumber' && typeof value === 'object') {
    if (value.primaryPhoneNumber) {
      const number = value.primaryPhoneNumber;
      const parts = [String(number).trim().startsWith('+') ? null : value.primaryPhoneCallingCode, number].filter(Boolean);
      if (parts.some(v => !['string', 'number'].includes(typeof v))) throw new Error('UNSUPPORTED_EXPORT_CELL');
      result = parts.join(' ');
    } else result = '';
  } else if (field === 'companyEmail' && typeof value === 'object') {
    result = value.primaryEmail ?? '';
    if (typeof result !== 'string') throw new Error('UNSUPPORTED_EXPORT_CELL');
  } else if (Array.isArray(value)) {
    if (value.some(v => v !== null && typeof v === 'object')) throw new Error('UNSUPPORTED_EXPORT_CELL');
    result = value.map(v => String(v)).join(', ');
  } else {
    if (typeof value === 'object') throw new Error('UNSUPPORTED_EXPORT_CELL');
    result = String(value);
  }
  if (result.length > 40_000) throw new Error('EXPORT_CELL_TOO_LARGE');
  return result;
}

export function sheetDataset(config, snapshot) {
  let bytes = 0;
  const formatters = new Map();
  const rows = snapshot.records.map(record => {
    const row = config.columns.map(column => {
      const field = columnField(column);
      let value = cell(field, field === 'opportunityId' ? record.id : record.data[sourceField(field)]);
      if (column.excludeLinePrefixes?.length) {
        const prefixes = column.excludeLinePrefixes.map(prefix => prefix.trim().toLowerCase());
        value = value.split(/\r\n|\n|\r/)
          .filter(line => !prefixes.some(prefix => line.trimStart().toLowerCase().startsWith(prefix))).join('\n');
      }
      if (value && column.format === 'datetime') {
        const date = new Date(value);
        if (!Number.isFinite(+date)) throw new Error('UNSUPPORTED_EXPORT_DATE');
        const timeZone = column.timeZone ?? 'UTC';
        if (!formatters.has(timeZone)) formatters.set(timeZone, new Intl.DateTimeFormat('en-IN', {
          timeZone, year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit',
          hourCycle: 'h23', timeZoneName: 'short',
        }));
        value = formatters.get(timeZone).format(date);
      }
      return value;
    });
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > MAX_EXPORT_BYTES) throw new Error('EXPORT_DATA_SIZE_LIMIT');
    return row;
  });
  return {
    version: 1, exportId: config.id, source: { object: 'opportunities', syncedAt: snapshot.syncedAt.toISOString() },
    columns: config.columns.map(columnField),
    rows,
  };
}

// A destination owns A:<last configured column> and all rows with an opportunity
// ID. Extra columns survive updates; removing a lead removes its entire row.
export function planSheetUpdate(dataset, sheet) {
  const { columns, rows } = dataset;
  if (rows.length > MAX_EXPORT_ROWS) throw new Error('EXPORT_ROW_LIMIT');
  const existing = new Map();
  const values = sheet.values;
  if (!Array.isArray(values)) throw new Error('INVALID_SHEET_VALUES');
  if (values.length && (!Array.isArray(values[0]) ||
      columns.some((column, index) => values[0][index] !== column) ||
      values[0].slice(columns.length).some(column => EXPORT_FIELDS.includes(column)))) {
    // A shortened column configuration must not silently reclassify previously
    // exported CRM columns as manual notes and leave their old data behind.
    throw new Error('EXPORT_HEADER_MISMATCH');
  }
  for (let row = 1; row < values.length; row++) {
    const cells = values[row];
    if (!Array.isArray(cells)) throw new Error('INVALID_SHEET_VALUES');
    if (!cells.some(value => value !== '' && value !== null)) continue;
    const id = cells[0];
    if (typeof id !== 'string' || !id.trim() || existing.has(id)) throw new Error('INVALID_SHEET_ROW_ID');
    existing.set(id, { row, cells });
  }
  const requests = [];
  let previousWriteBytes = 0;
  const write = (row, cells) => {
    // Explicit stringValue preserves phone zeros and treats '=...' as literal text.
    const values = { values: cells.map(value => ({ userEnteredValue: { stringValue: value } })) };
    const previous = requests.at(-1)?.updateCells;
    const bytes = Buffer.byteLength(JSON.stringify(values));
    if (previous?.range.endRowIndex === row && previous.rows.length < 100 &&
        previousWriteBytes + bytes < 500_000) {
      previous.range.endRowIndex++;
      previous.rows.push(values);
      previousWriteBytes += bytes;
    } else {
      previousWriteBytes = bytes;
      requests.push({ updateCells: {
        range: { sheetId: sheet.sheetId, startRowIndex: row, endRowIndex: row + 1,
          startColumnIndex: 0, endColumnIndex: columns.length },
        rows: [values], fields: 'userEnteredValue',
      } });
    }
  };
  if (!values.length) write(0, columns);
  let nextRow = Math.max(1, values.length), added = 0, updated = 0;
  const desiredIds = new Set();
  for (const cells of rows) {
    const id = cells[0];
    if (typeof id !== 'string' || !id || desiredIds.has(id) || cells.length !== columns.length) {
      throw new Error('INVALID_EXPORT_ROW');
    }
    desiredIds.add(id);
    const old = existing.get(id);
    if (!old) { write(nextRow++, cells); added++; }
    else if (cells.some((value, index) => value !== (old.cells[index] ?? ''))) { write(old.row, cells); updated++; }
  }
  if (nextRow > MAX_SHEET_ROWS) throw new Error('SHEET_ROW_LIMIT');
  const grid = { rowCount: Math.max(sheet.rowCount, nextRow), columnCount: Math.max(sheet.columnCount, columns.length) };
  if (grid.rowCount !== sheet.rowCount || grid.columnCount !== sheet.columnCount) requests.unshift({
    updateSheetProperties: { properties: { sheetId: sheet.sheetId, gridProperties: grid },
      fields: 'gridProperties.rowCount,gridProperties.columnCount' },
  });
  const removedRows = [...existing].filter(([id]) => !desiredIds.has(id)).map(([, row]) => row.row).sort((a, b) => b - a);
  // Delete bottom-up, after all updates/appends, so original row indexes stay valid.
  for (const row of removedRows) {
    const previous = requests.at(-1)?.deleteDimension?.range;
    if (previous?.startIndex === row + 1) previous.startIndex = row;
    else requests.push({ deleteDimension: {
      range: { sheetId: sheet.sheetId, dimension: 'ROWS', startIndex: row, endIndex: row + 1 },
    } });
  }
  return { requests, added, updated, removed: removedRows.length, matched: rows.length };
}
