import { randomUUID } from 'node:crypto';
import { planSheetUpdate, sheetDataset, validateSheetExport } from '../lib/sheet-export.js';
import { conversionDatasets, planConversionUpdate } from '../lib/sheet-conversions.js';

export function exportErrorCode(error) {
  return /^(?:SHEETS?|EXPORT|INVALID|UNSUPPORTED)_[A-Z0-9_]+$/.test(error?.message)
    ? error.message : 'SHEET_EXPORT_FAILED';
}

export function createSheetExportEngine({ repository, sheets, enabled, clock = () => new Date() }) {
  return async function runSheetExports() {
    if (!enabled) return { status: 'disabled' };
    const token = randomUUID();
    if (!(await repository.claim(token))) return { status: 'skipped', reason: 'locked' };
    const results = [];
    const startedAt = +clock();
    const assertCurrent = async () => {
      if (+clock() - startedAt > 120_000) throw new Error('EXPORT_TIME_BUDGET');
      await repository.renew(token);
    };
    try {
      const configurations = await repository.configurations();
      for (const input of configurations) {
        try {
          await assertCurrent();
          const config = validateSheetExport(input);
          const snapshot = await repository.snapshot(config, clock());
          const dataset = sheetDataset(config, snapshot);
          const sheet = await sheets.read(config);
          const { requests, ...counts } = planSheetUpdate(dataset, sheet);
          let conversionCounts;
          if (config.options.conversions) {
            const { state } = await repository.conversionSnapshot(config, token, clock(), { expectedSyncedAt: snapshot.syncedAt });
            const feeds = conversionDatasets(state, config.options.conversions);
            // Validate both dedicated tabs before mutating either. All requests
            // share the parent workbook, lease and durable episode ledger.
            const feedRequests = [];
            for (const feed of feeds) {
              await assertCurrent();
              const target = { ...config, sheetId: feed.sheetId };
              feedRequests.push(...planConversionUpdate(feed, await sheets.read(target)));
            }
            requests.push(...feedRequests);
            conversionCounts = { upload: feeds[0].rows.length, retractions: feeds[1].rows.length };
          }
          await sheets.write(config, requests, assertCurrent);
          await assertCurrent();
          await repository.recordResult(config.id, { status: 'ok', syncedAt: snapshot.syncedAt });
          results.push({ id: config.id, status: 'ok', ...counts, ...(conversionCounts ? { conversions: conversionCounts } : {}) });
        } catch (error) {
          const code = exportErrorCode(error);
          results.push({ id: input.id, status: 'error', error: code });
          if (code === 'EXPORT_LEASE_LOST') break;
          // Record budget failures while still owning the lease, so a slow sheet
          // moves behind less recently attempted destinations on the next tick.
          await repository.renew(token);
          await repository.recordResult(input.id, { status: 'error', error: code });
          if (code === 'EXPORT_TIME_BUDGET') break;
        }
      }
      return { status: results.some(result => result.status === 'error') ? 'partial' : 'ok', exports: results };
    } finally { await repository.release(token); }
  };
}
