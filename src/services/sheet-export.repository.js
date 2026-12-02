import { conversionEvents, conversionSeed, evolveConversions } from '../lib/sheet-conversions.js';
import { MAX_EXPORT_BYTES, MAX_EXPORT_ROWS, columnField, sourceField, validateSheetExport } from '../lib/sheet-export.js';

const FRESH_MS = 20 * 60_000;

export function createSheetExportRepository(db) {
  return {
    async configurations() {
      return db.$queryRaw`
        SELECT e.id,e.enabled,e.spreadsheet_id AS "spreadsheetId",e.sheet_id AS "sheetId",e.filters,e.columns,e.options
        FROM public.crm_sheet_exports e
        LEFT JOIN public.sync_checkpoints c ON c.object='sheet-export:'||e.id
        WHERE e.enabled ORDER BY c.last_run_at NULLS FIRST,e.id`;
    },
    async configuration(id) {
      const [row] = await db.$queryRaw`
        SELECT id,enabled,spreadsheet_id AS "spreadsheetId",sheet_id AS "sheetId",filters,columns,options
        FROM public.crm_sheet_exports WHERE id=${id}`;
      if (!row) throw new Error('SHEET_EXPORT_NOT_FOUND');
      return row;
    },
    async saveConfiguration(input) {
      const config = validateSheetExport(input, { destinationRequired: input.enabled === true });
      await db.$transaction(async tx => {
        await tx.$executeRawUnsafe('LOCK TABLE public.crm_sheet_exports IN SHARE ROW EXCLUSIVE MODE');
        const others = await tx.$queryRaw`SELECT sheet_id AS "sheetId",options FROM public.crm_sheet_exports
          WHERE spreadsheet_id=${config.spreadsheetId} AND id<>${config.id}`;
        const targets = row => [row.sheetId, row.options?.conversions?.uploadSheetId, row.options?.conversions?.retractionsSheetId]
          .filter(id => id !== null && id !== undefined);
        if (others.some(row => targets(row).some(id => targets(config).includes(id)))) throw new Error('EXPORT_DESTINATION_CONFLICT');
        await tx.$executeRaw`
          INSERT INTO public.crm_sheet_exports(id,enabled,spreadsheet_id,sheet_id,filters,columns,options)
          VALUES (${config.id},${config.enabled},${config.spreadsheetId},${config.sheetId},
            ${JSON.stringify(config.filters)}::jsonb,${JSON.stringify(config.columns)}::jsonb,${JSON.stringify(config.options)}::jsonb)
          ON CONFLICT(id) DO UPDATE SET enabled=EXCLUDED.enabled,spreadsheet_id=EXCLUDED.spreadsheet_id,
            sheet_id=EXCLUDED.sheet_id,filters=EXCLUDED.filters,columns=EXCLUDED.columns,options=EXCLUDED.options,updated_at=now()`;
      });
      return config;
    },
    async snapshot(input, now = new Date()) {
      const config = validateSheetExport(input, { destinationRequired: false });
      // Check health and read the filtered projection in one consistent snapshot.
      // No network calls, full CRM bodies, or incomplete pagination leave this layer.
      return db.$transaction(async tx => {
        await tx.$executeRawUnsafe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        return readSnapshot(tx, config, now);
      }, { timeout: 15000 });
    },
    async seedConversions(id, input) {
      const state = conversionSeed(input);
      return db.$transaction(async tx => {
        const [config] = await tx.$queryRaw`SELECT enabled,options FROM public.crm_sheet_exports WHERE id=${id} FOR UPDATE`;
        if (!config || config.enabled || !config.options?.conversions) throw new Error('EXPORT_BASELINE_REQUIRES_DISABLED_SUBSCRIPTION');
        const inserted = await tx.$executeRaw`INSERT INTO public.crm_sheet_conversion_state(export_id,state)
          VALUES (${id},${JSON.stringify(state)}::jsonb) ON CONFLICT(export_id) DO NOTHING`;
        if (inserted !== 1) throw new Error('EXPORT_BASELINE_ALREADY_INITIALIZED');
        return { seeded: state.seeds.length };
      });
    },
    async conversionSnapshot(config, token, now = new Date(), { preview = false, expectedSyncedAt = null } = {}) {
      return db.$transaction(async tx => {
        await tx.$executeRawUnsafe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const [stored] = await tx.$queryRaw`SELECT state FROM public.crm_sheet_conversion_state WHERE export_id=${config.id}`;
        const previous = stored?.state;
        const sourceConfig = { ...config, columns: ['opportunityId', 'gclid', 'stage'] };
        const snapshot = await readSnapshot(tx, sourceConfig, now, Object.keys(previous?.leads ?? {}));
        if (expectedSyncedAt && +expectedSyncedAt !== +snapshot.syncedAt) throw new Error('EXPORT_SOURCE_CHANGED');
        const [history] = await tx.$queryRaw`SELECT last_run_status AS status,last_run_at AS at
          FROM public.sync_checkpoints WHERE object='stage-events'`;
        if (history?.status !== 'ok' || +new Date(history.at) < +snapshot.syncedAt || +now - +new Date(history.at) > FRESH_MS) {
          throw new Error('EXPORT_HISTORY_UNAVAILABLE');
        }
        const ids = JSON.stringify(snapshot.records.map(row => row.id));
        const native = await tx.$queryRaw`SELECT event_id AS id,opportunity_id AS "leadId",to_stage AS "toStage",happened_at AS at
          FROM public.crm_stage_events WHERE opportunity_id IN (SELECT jsonb_array_elements_text(${ids}::jsonb))
          ORDER BY happened_at,event_id LIMIT 50001`;
        const polls = await tx.$queryRaw`SELECT id::text,opportunity_id AS "leadId",to_stage AS "toStage",detected_at AS "detectedAt"
          FROM public.stage_transitions WHERE opportunity_id IN (SELECT jsonb_array_elements_text(${ids}::jsonb))
          ORDER BY detected_at,id LIMIT 50001`;
        if (native.length > 50000 || polls.length > 50000) throw new Error('EXPORT_HISTORY_LIMIT');
        const records = snapshot.records.map(row => ({ id: row.id, gclid: row.data.gclidGoogleAds, stage: row.data.stage, polledAt: row.polledAt, eligible: row.eligible }));
        const state = evolveConversions(previous, records, conversionEvents(records, native, polls, snapshot.syncedAt), config.options.conversions);
        if (!preview) {
          // Fence the DB commit too, not only HTTP writes. Holding this row lock
          // makes a lease takeover wait until the ledger transaction completes.
          const renewed = await tx.$executeRaw`UPDATE public.sync_checkpoints SET last_run_at=now()
            WHERE object='__sheet_export_lock__' AND last_run_status=${token} AND last_run_at>now()-interval '5 minutes'`;
          if (renewed !== 1) throw new Error('EXPORT_LEASE_LOST');
          await tx.$executeRaw`INSERT INTO public.crm_sheet_conversion_state(export_id,state)
            VALUES (${config.id},${JSON.stringify(state)}::jsonb) ON CONFLICT(export_id) DO UPDATE SET state=EXCLUDED.state,updated_at=now()`;
        }
        return { state, syncedAt: snapshot.syncedAt };
      }, { timeout: 15000 });
    },
    async claim(token) {
      const rows = await db.$queryRaw`
        INSERT INTO public.sync_checkpoints(object,last_run_status,last_run_at)
        VALUES ('__sheet_export_lock__',${token},now())
        ON CONFLICT(object) DO UPDATE SET last_run_status=EXCLUDED.last_run_status,last_run_at=now()
        WHERE sync_checkpoints.last_run_status='idle' OR sync_checkpoints.last_run_at<now()-interval '5 minutes'
        RETURNING object`;
      return rows.length === 1;
    },
    async renew(token) {
      const count = await db.$executeRaw`
        UPDATE public.sync_checkpoints SET last_run_at=now()
        WHERE object='__sheet_export_lock__' AND last_run_status=${token}
          AND last_run_at>now()-interval '5 minutes'`;
      if (count !== 1) throw new Error('EXPORT_LEASE_LOST');
    },
    async release(token) {
      await db.$executeRaw`
        UPDATE public.sync_checkpoints SET last_run_status='idle'
        WHERE object='__sheet_export_lock__' AND last_run_status=${token}`;
    },
    async recordResult(id, { status, syncedAt = null, error = null }) {
      await db.$executeRaw`
        INSERT INTO public.sync_checkpoints(object,last_run_at,last_run_status,last_updated_at,last_error)
        VALUES (${'sheet-export:' + id},now(),${status},${syncedAt},${error})
        ON CONFLICT(object) DO UPDATE SET last_run_at=now(),last_run_status=EXCLUDED.last_run_status,
          last_error=EXCLUDED.last_error,
          last_updated_at=CASE WHEN EXCLUDED.last_run_status='ok'
            THEN GREATEST(sync_checkpoints.last_updated_at,EXCLUDED.last_updated_at)
            ELSE sync_checkpoints.last_updated_at END`;
    },
  };
}

async function readSnapshot(tx, config, now, retainedIds = []) {
  const checkpoints = await tx.$queryRaw`
    SELECT object,last_run_status AS status,last_run_at AS at FROM public.sync_checkpoints
    WHERE object IN ('opportunities','__sync_lock__')`;
  const checkpoint = checkpoints.find(row => row.object === 'opportunities');
  const lock = checkpoints.find(row => row.object === '__sync_lock__');
  const age = +now - +new Date(checkpoint?.at ?? 0);
  if (checkpoint?.status !== 'ok' || !Number.isFinite(age) || age < 0 || age > FRESH_MS ||
      (lock?.status === 'locked' && +now - +new Date(lock.at) < FRESH_MS)) {
    throw new Error('EXPORT_SOURCE_UNAVAILABLE');
  }
  const [result] = await tx.$queryRaw`
    WITH source AS (
    SELECT o.opportunity_id AS id,o.data,o.last_polled_at AS polled_at,
      (o.deleted_at IS NULL AND o.data->>'deletedAt' IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(${JSON.stringify(config.filters.map(filter => ({ ...filter, field: sourceField(filter.field) })))}::jsonb) AS f
        WHERE NOT COALESCE(CASE f->>'op'
          WHEN 'eq' THEN
            (CASE WHEN f->>'field'='opportunityId' THEN o.opportunity_id ELSE o.data->>(f->>'field') END)=f->>'value'
          WHEN 'in' THEN EXISTS (
            SELECT 1 FROM jsonb_array_elements_text(f->'value') AS v
            WHERE v=(CASE WHEN f->>'field'='opportunityId' THEN o.opportunity_id ELSE o.data->>(f->>'field') END))
          WHEN 'containsAny' THEN jsonb_typeof(o.data->(f->>'field'))='array' AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(f->'value') AS v
            WHERE o.data->(f->>'field') @> jsonb_build_array(v))
          ELSE false END,false))) AS eligible
    FROM public.opportunities o
    ), matched AS MATERIALIZED (
      SELECT id,polled_at,eligible,
        (SELECT jsonb_object_agg(field,source.data->field)
          FROM jsonb_array_elements_text(${JSON.stringify(config.columns.map(column => sourceField(columnField(column))))}::jsonb) AS field) AS data
      FROM source WHERE eligible OR id IN (SELECT jsonb_array_elements_text(${JSON.stringify(retainedIds)}::jsonb))
      ORDER BY id LIMIT ${MAX_EXPORT_ROWS + 1}
    ), totals AS (
      SELECT count(*)::int AS count,
        COALESCE(sum(octet_length(data::text)+octet_length(id)),0) AS bytes FROM matched
    )
    SELECT count,bytes,CASE WHEN count<=${MAX_EXPORT_ROWS} AND bytes<=${MAX_EXPORT_BYTES}
      THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'data',data,'polledAt',polled_at,'eligible',eligible) ORDER BY id) FROM matched),'[]'::jsonb)
      ELSE '[]'::jsonb END AS records FROM totals`;
  if (result.count > MAX_EXPORT_ROWS) throw new Error('EXPORT_ROW_LIMIT');
  if (Number(result.bytes) > MAX_EXPORT_BYTES) throw new Error('EXPORT_DATA_SIZE_LIMIT');
  return { syncedAt: new Date(checkpoint.at), records: result.records };
}
