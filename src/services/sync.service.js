import prisma from "../lib/prisma.js";
import { listRecordPages } from "./twenty.service.js";
import { createSyncEngine } from "./sync-engine.js";
import { runLeadReminders } from "./lead-reminder.service.js";
import { runSheetExports } from "./sheet-export.service.js";
import { syncStageHistory } from './stage-history.service.js';

const engine = createSyncEngine({ prisma, listRecordPages, syncStageHistory: async () =>
  process.env.CRM_SHEET_EXPORTS_ENABLED === 'true'
    ? syncStageHistory(prisma, listRecordPages) : { skipped: true } });

export async function runSync(options) {
  const summary = await engine.runSync(options);
  if (!summary.skipped) {
    // The reminder source checks opportunity freshness itself. Unrelated notes
    // or tasks failures must not postpone assignment observation and its clock.
    try { summary.reminders = await runLeadReminders({ preview: false }); }
    catch { summary.reminders = { status: "error", reason: "REMINDER_RUN_FAILED" }; }
    if (["partial", "source_unavailable", "error"].includes(summary.reminders.status)) summary.status = "partial";
    // Reuse this cron tick; the exporter checks the completed DB snapshot itself.
    // Each destination's result is separate from CRM/reminder checkpoints.
    try { summary.sheetExports = await runSheetExports(); }
    catch { summary.sheetExports = { status: "error", error: "SHEET_EXPORT_RUN_FAILED" }; }
    if (["partial", "error"].includes(summary.sheetExports.status)) summary.status = "partial";
  }
  return summary;
}
