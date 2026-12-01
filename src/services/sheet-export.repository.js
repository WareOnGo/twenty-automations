import { MAX_EXPORT_BYTES, MAX_EXPORT_ROWS, columnField, sourceField, validateSheetExport } from '../lib/sheet-export.js';

const FRESH_MS = 20 * 60_000;

export function createSheetExportRepository(db) {
  return {
    async configurations() {
      return db.$queryRaw`
        SELECT e.id,e.enabled,e.spreadsheet_id AS "spreadsheetId",e.sheet_id AS "sheetId",e.filters,e.columns
        FROM public.crm_sheet_exports e
        LEFT JOIN public.sync_checkpoints c ON c.object='sheet-export:'||e.id
        WHERE e.enabled ORDER BY c.last_run_at NULLS FIRST,e.id`;
    },
    async configuration(id) {
      const [row] = await db.$queryRaw`
        SELECT id,enabled,spreadsheet_id AS "spreadsheetId",sheet_id AS "sheetId",filters,columns
        FROM public.crm_sheet_exports WHERE id=${id}`;
      if (!row) throw new Error('SHEET_EXPORT_NOT_FOUND');
      return row;
    },
    async saveConfiguration(input) {
      const config = validateSheetExport(input, { destinationRequired: input.enabled === true });
      await db.$executeRaw`
        INSERT INTO public.crm_sheet_exports(id,enabled,spreadsheet_id,sheet_id,filters,columns)
        VALUES (${config.id},${config.enabled},${config.spreadsheetId},${config.sheetId},
          ${JSON.stringify(config.filters)}::jsonb,${JSON.stringify(config.columns)}::jsonb)
        ON CONFLICT(id) DO UPDATE SET enabled=EXCLUDED.enabled,spreadsheet_id=EXCLUDED.spreadsheet_id,
          sheet_id=EXCLUDED.sheet_id,filters=EXCLUDED.filters,columns=EXCLUDED.columns,updated_at=now()`;
      return config;
    },
    async snapshot(input, now = new Date()) {
      const config = validateSheetExport(input, { destinationRequired: false });
      // Check health and read the filtered projection in one consistent snapshot.
      // No network calls, full CRM bodies, or incomplete pagination leave this layer.
      return db.$transaction(async tx => {
        await tx.$executeRawUnsafe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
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
          WITH matched AS MATERIALIZED (
          SELECT o.opportunity_id AS id,
            (SELECT jsonb_object_agg(field,o.data->field)
              FROM jsonb_array_elements_text(${JSON.stringify(config.columns.map(column => sourceField(columnField(column))))}::jsonb) AS field) AS data
          FROM public.opportunities o
          WHERE o.deleted_at IS NULL AND o.data->>'deletedAt' IS NULL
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
                ELSE false END,false))
          ORDER BY o.opportunity_id LIMIT ${MAX_EXPORT_ROWS + 1}
          ), totals AS (
            SELECT count(*)::int AS count,
              COALESCE(sum(octet_length(data::text)+octet_length(id)),0) AS bytes FROM matched
          )
          SELECT count,bytes,CASE WHEN count<=${MAX_EXPORT_ROWS} AND bytes<=${MAX_EXPORT_BYTES}
            THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id',id,'data',data) ORDER BY id) FROM matched),'[]'::jsonb)
            ELSE '[]'::jsonb END AS records FROM totals`;
        if (result.count > MAX_EXPORT_ROWS) throw new Error('EXPORT_ROW_LIMIT');
        if (Number(result.bytes) > MAX_EXPORT_BYTES) throw new Error('EXPORT_DATA_SIZE_LIMIT');
        return { syncedAt: new Date(checkpoint.at), records: result.records };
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
