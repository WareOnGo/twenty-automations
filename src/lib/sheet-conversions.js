// Conversion episodes are durable before delivery: a lost Sheets response must
// never change an already published timestamp or append a second adjustment.
export const UPLOAD_HEADERS = ['Google Click ID', 'Conversion Name', 'Conversion Time'];
export const RETRACTION_HEADERS = ['Google Click ID', 'Conversion Name', 'Conversion Time', 'Adjustment Time', 'Adjustment Type'];
const validDate = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value));
const iso = value => new Date(value).toISOString();

export function validateConversionOptions(value, parentSheetId) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['uploadSheetId', 'retractionsSheetId', 'name', 'from', 'qualifiedStages', 'retractionStage'].includes(key)) ||
      ![value.uploadSheetId, value.retractionsSheetId].every(id => Number.isSafeInteger(id) && id >= 0) ||
      new Set([parentSheetId, value.uploadSheetId, value.retractionsSheetId]).size !== 3 ||
      typeof value.name !== 'string' || !value.name.trim() || value.name.length > 200 || /[\r\n]/.test(value.name) ||
      !validDate(value.from) || !Array.isArray(value.qualifiedStages) || !value.qualifiedStages.length || value.qualifiedStages.length > 50 ||
      value.qualifiedStages.some(stage => typeof stage !== 'string' || !/^[A-Z][A-Z0-9_]{0,99}$/.test(stage)) ||
      new Set(value.qualifiedStages).size !== value.qualifiedStages.length ||
      typeof value.retractionStage !== 'string' || !/^[A-Z][A-Z0-9_]{0,99}$/.test(value.retractionStage) ||
      value.qualifiedStages.includes(value.retractionStage)) throw new Error('INVALID_EXPORT_CONVERSIONS');
  return value;
}

export function conversionTime(value) {
  // The feeds explicitly use IST with an offset, always as text, never a serial.
  const date = new Date(value);
  if (!Number.isFinite(+date)) throw new Error('INVALID_EXPORT_CONVERSION_TIME');
  return new Date(+date + 330 * 60_000).toISOString().slice(0, 19).replace('T', ' ') + '+05:30';
}

export function conversionSeed(input) {
  if (!input || !validDate(input.through) || !Array.isArray(input.conversions) || !input.conversions.length || input.conversions.length > 10000 ||
      input.conversions.some(row => typeof row?.gclid !== 'string' || !row.gclid.length || row.gclid.length > 2000 ||
        !validDate(row.conversionAt) || Date.parse(row.conversionAt) > Date.parse(input.through)) ||
      new Set(input.conversions.map(row => row.gclid)).size !== input.conversions.length) throw new Error('INVALID_EXPORT_CONVERSION_BASELINE');
  return { version: 1, leads: {}, episodes: [], initialized: false, seededThrough: iso(input.through),
    seeds: input.conversions.map(row => ({ gclid: row.gclid, conversionAt: iso(row.conversionAt) })) };
}

// Native audit takes precedence. A legacy poll is only evidence of when the
// poller saw a stage; changed_at (= record updatedAt) is NOT a conversion clock.
export function conversionEvents(records, native, polls, observedAt) {
  const events = [];
  for (const record of records) {
    const through = +new Date(record.polledAt ?? observedAt);
    const audit = native.filter(event => event.leadId === record.id && +new Date(event.at) <= through)
      .map(event => ({ ...event, at: iso(event.at), key: 'audit:' + event.id, provenance: 'audit' }));
    events.push(...audit);
    for (const event of polls.filter(event => event.leadId === record.id)) {
      const at = iso(event.detectedAt);
      const latest = audit.filter(e => e.at <= at).sort(order).at(-1);
      if (latest?.toStage === event.toStage) continue;
      events.push({ leadId: record.id, toStage: event.toStage, at,
        key: 'poll:' + event.id, provenance: 'observed' });
    }
    const last = events.filter(event => event.leadId === record.id).sort(order).at(-1);
    if (last?.toStage !== record.stage) {
      events.push({ leadId: record.id, toStage: record.stage, at: iso(Math.max(through, +new Date(last?.at ?? 0))),
        key: 'snapshot:' + iso(through), provenance: 'observed' });
    }
  }
  return events.sort(order);
}
const order = (a, b) => a.at.localeCompare(b.at) || a.key.localeCompare(b.key);

export function evolveConversions(previous, records, events, options) {
  const fingerprint = JSON.stringify({ name: options.name, from: options.from,
    qualifiedStages: [...options.qualifiedStages].sort(), retractionStage: options.retractionStage });
  if (previous?.policy && previous.policy !== fingerprint) throw new Error('EXPORT_CONVERSION_POLICY_CHANGED');
  const state = structuredClone(previous ?? { version: 1, leads: {}, episodes: [], initialized: false });
  state.policy = fingerprint;
  if (state.version !== 1) throw new Error('EXPORT_CONVERSION_STATE_VERSION');
  const qualified = new Set(options.qualifiedStages);
  const rows = new Map(records.map(row => [row.id, row]));
  events = [...events];
  for (const record of records) {
    const lead = Object.hasOwn(state.leads, record.id) ? state.leads[record.id] : null;
    if (lead && lead.gclid !== record.gclid) throw new Error('EXPORT_CONVERSION_ID_CHANGED');
    if (lead?.eligible === false && record.eligible !== false && qualified.has(record.stage)) {
      events.push({ leadId: record.id, toStage: record.stage, at: iso(record.polledAt),
        key: 'snapshot:eligible:' + iso(record.polledAt), provenance: 'observed' });
    }
  }
  const groupActive = gclid => Object.values(state.leads).some(lead => lead.gclid === gclid && lead.active);
  const open = gclid => state.episodes.find(episode => episode.gclid === gclid && !episode.retractedAt);
  const apply = selected => {
    const ordered = [...selected].sort(order);
    for (let i = 0; i < ordered.length;) {
      const at = ordered[i].at;
      const before = new Map(), provenance = new Map();
      // Simultaneous changes across duplicate submissions form one observation.
      // Moving validity from A to B at the same instant is not a retraction.
      while (i < ordered.length && ordered[i].at === at) {
        const event = ordered[i++];
        const record = rows.get(event.leadId);
        if (!record) continue;
        let lead = Object.hasOwn(state.leads, event.leadId) ? state.leads[event.leadId] : null;
        if (lead && lead.gclid !== record.gclid) throw new Error('EXPORT_CONVERSION_ID_CHANGED');
        if (typeof record.gclid !== 'string' || !record.gclid.length) continue;
        if (record.gclid.length > 2000 || !event.toStage) throw new Error('INVALID_EXPORT_CONVERSION_SOURCE');
        if (!lead) {
          lead = { gclid: record.gclid, active: false, at: null, key: '' };
          Object.defineProperty(state.leads, event.leadId, { value: lead, enumerable: true, writable: true, configurable: true });
        }
        if (lead.at && (at < lead.at || at === lead.at && event.key <= lead.key)) continue;
        if (!before.has(record.gclid)) before.set(record.gclid, groupActive(record.gclid));
        if (record.eligible !== false && qualified.has(event.toStage) && at >= iso(options.from)) {
          lead.active = true; provenance.set(record.gclid, event.provenance);
        } else if (event.toStage === options.retractionStage) lead.active = false;
        lead.at = at; lead.key = event.key; lead.stage = event.toStage;
      }
      for (const [gclid, wasActive] of before) {
        const isActive = groupActive(gclid);
        if (!wasActive && isActive && !open(gclid)) {
          if (state.episodes.some(e => e.gclid === gclid && e.retractedAt && e.retractedAt >= at)) {
            throw new Error('EXPORT_CONVERSION_LATE_HISTORY');
          }
          state.episodes.push({ gclid, conversionAt: at, provenance: provenance.get(gclid) });
        } else if (wasActive && !isActive) {
          const episode = open(gclid);
          if (episode) {
            if (Math.floor(+new Date(at) / 1000) <= Math.floor(+new Date(episode.conversionAt) / 1000)) {
              throw new Error('EXPORT_CONVERSION_TIME_COLLISION');
            }
            episode.retractedAt = at;
          }
        }
      }
    }
  };
  if (!state.initialized) {
    const seeds = state.seeds ?? [];
    const cutoff = state.seededThrough;
    if (seeds.length && !validDate(cutoff)) throw new Error('INVALID_EXPORT_CONVERSION_BASELINE');
    apply(events.filter(event => !cutoff || event.at <= cutoff));
    // Before initial delivery, closed historical episodes were never exported.
    state.episodes = state.episodes.filter(episode => !episode.retractedAt);
    for (const seed of seeds) {
      if (typeof seed.gclid !== 'string' || !seed.gclid || !validDate(seed.conversionAt)) throw new Error('INVALID_EXPORT_CONVERSION_BASELINE');
      const episode = open(seed.gclid);
      if (episode) { episode.conversionAt = iso(seed.conversionAt); episode.provenance = 'prior-upload'; episode.seeded = true; }
      else {
        const invalidated = Object.values(state.leads).filter(lead => lead.gclid === seed.gclid && lead.stage === options.retractionStage)
          .map(lead => lead.at).sort().at(-1);
        if (!invalidated || invalidated <= iso(seed.conversionAt)) throw new Error('EXPORT_CONVERSION_BASELINE_UNRESOLVED');
        state.episodes.push({ gclid: seed.gclid, conversionAt: iso(seed.conversionAt), retractedAt: invalidated,
          provenance: 'prior-upload', seeded: true });
      }
    }
    apply(events.filter(event => cutoff && event.at > cutoff));
    state.episodes = state.episodes.filter(episode => !episode.retractedAt || episode.seeded);
    delete state.seeds; delete state.seededThrough;
    state.initialized = true;
  } else {
    apply(events);
  }
  for (const record of records) {
    if (Object.hasOwn(state.leads, record.id)) state.leads[record.id].eligible = record.eligible !== false;
  }
  if (Object.keys(state.leads).length > 10000 || state.episodes.length > 10000 ||
      Buffer.byteLength(JSON.stringify(state)) > 8 * 1024 * 1024) throw new Error('EXPORT_CONVERSION_STATE_LIMIT');
  return state;
}

export function conversionDatasets(state, options) {
  const active = state.episodes.filter(episode => !episode.retractedAt);
  if (new Set(active.map(episode => episode.gclid)).size !== active.length) throw new Error('INVALID_EXPORT_CONVERSION_DUPLICATES');
  return [
    { sheetId: options.uploadSheetId, columns: UPLOAD_HEADERS,
      rows: active.map(e => [e.gclid, options.name, conversionTime(e.conversionAt)]) },
    { sheetId: options.retractionsSheetId, columns: RETRACTION_HEADERS,
      rows: state.episodes.filter(e => e.retractedAt).map(e => [e.gclid, options.name, conversionTime(e.conversionAt), conversionTime(e.retractedAt), 'RETRACT']) },
  ];
}

// These are dedicated machine-consumed tabs. All managed cells are explicit
// strings (including =... GCLIDs); clearing stale rows converges after lost ACKs.
export function planConversionUpdate(dataset, sheet) {
  const { columns, rows } = dataset;
  const expected = [columns, ...rows];
  if (expected.length > 10001 || Buffer.byteLength(JSON.stringify(expected)) > 8 * 1024 * 1024) throw new Error('EXPORT_DATA_SIZE_LIMIT');
  if (sheet.values.length && (columns.some((v, i) => sheet.values[0][i] !== v) ||
      sheet.values.some(row => row.slice(columns.length).some(v => v !== '' && v !== null)))) throw new Error('EXPORT_HEADER_MISMATCH');
  if (JSON.stringify(sheet.values) === JSON.stringify(expected)) return [];
  const requests = [];
  const height = Math.max(expected.length, sheet.values.length);
  if (height > sheet.rowCount || columns.length > sheet.columnCount) requests.push({ updateSheetProperties: {
    properties: { sheetId: sheet.sheetId, gridProperties: { rowCount: Math.max(height, sheet.rowCount), columnCount: Math.max(columns.length, sheet.columnCount) } },
    fields: 'gridProperties.rowCount,gridProperties.columnCount' } });
  for (let start = 0; start < height; start += 100) requests.push({ updateCells: {
    range: { sheetId: sheet.sheetId, startRowIndex: start, endRowIndex: Math.min(start + 100, height), startColumnIndex: 0, endColumnIndex: columns.length },
    rows: expected.slice(start, start + 100).map(row => ({ values: row.map(value => ({ userEnteredValue: { stringValue: value }, userEnteredFormat: { numberFormat: { type: 'TEXT' } } })) })),
    fields: 'userEnteredValue,userEnteredFormat.numberFormat',
  } });
  return requests;
}
