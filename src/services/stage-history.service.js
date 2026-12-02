// Called inside the existing CRM sync lock. Persist only stage diffs, never full
// timeline bodies. A failed page retains the watermark and blocks conversions.
export async function syncStageHistory(db, listRecordPages, { forceFrom = null } = {}) {
  const configs = await db.$queryRaw`SELECT options->'conversions'->>'from' AS since
    FROM public.crm_sheet_exports WHERE enabled AND options ? 'conversions'`;
  if (!configs.length && !forceFrom) return { skipped: true };
  const [checkpoint] = await db.$queryRaw`SELECT last_updated_at AS watermark FROM public.sync_checkpoints WHERE object='stage-events'`;
  const start = forceFrom ?? (checkpoint?.watermark
    ? new Date(+new Date(checkpoint.watermark) - 10 * 60_000).toISOString() : configs.map(row => row.since).sort()[0]);
  let watermark = checkpoint?.watermark ? new Date(checkpoint.watermark) : null;
  let scanned = 0, saved = 0;
  try {
    for await (const page of listRecordPages('timelineActivities', { sinceISO: start, depth: 0, pageLimit: 200 })) {
      scanned += page.length;
      if (scanned > 100000) throw new Error('EXPORT_HISTORY_LIMIT');
      const events = [];
      for (const row of page) {
        const updatedAt = new Date(row.updatedAt);
        if (!Number.isFinite(+updatedAt)) throw new Error('EXPORT_HISTORY_INVALID');
        if (!watermark || updatedAt > watermark) watermark = updatedAt;
        const diff = row.properties?.diff?.stage;
        if (!diff || !row.targetOpportunityId || row.deletedAt) continue;
        if (typeof diff.after !== 'string' || !diff.after || !Number.isFinite(Date.parse(row.happensAt))) throw new Error('EXPORT_HISTORY_INVALID');
        events.push({ id: row.id, leadId: row.targetOpportunityId, fromStage: diff.before ?? null,
          toStage: diff.after, at: row.happensAt, updatedAt: row.updatedAt });
      }
      if (events.length) await db.$executeRaw`
        INSERT INTO public.crm_stage_events(event_id,opportunity_id,from_stage,to_stage,happened_at,source_updated_at)
        SELECT e->>'id',e->>'leadId',e->>'fromStage',e->>'toStage',(e->>'at')::timestamptz,(e->>'updatedAt')::timestamptz
        FROM jsonb_array_elements(${JSON.stringify(events)}::jsonb) e
        ON CONFLICT(event_id) DO NOTHING`;
      saved += events.length;
    }
    await db.$executeRaw`INSERT INTO public.sync_checkpoints(object,last_updated_at,last_run_at,last_run_status)
      VALUES ('stage-events',${watermark},now(),'ok') ON CONFLICT(object) DO UPDATE SET
      last_updated_at=GREATEST(sync_checkpoints.last_updated_at,EXCLUDED.last_updated_at),last_run_at=now(),last_run_status='ok',last_error=NULL`;
    return { scanned, saved };
  } catch {
    await db.$executeRaw`INSERT INTO public.sync_checkpoints(object,last_run_at,last_run_status,last_error)
      VALUES ('stage-events',now(),'error','EXPORT_HISTORY_SYNC_FAILED') ON CONFLICT(object) DO UPDATE SET
      last_run_at=now(),last_run_status='error',last_error='EXPORT_HISTORY_SYNC_FAILED'`;
    throw new Error('EXPORT_HISTORY_SYNC_FAILED');
  }
}
