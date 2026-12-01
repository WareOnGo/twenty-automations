import prisma from '../lib/prisma.js';
import { createSheetExportRepository } from './sheet-export.repository.js';
import { createGoogleSheetsClient } from './google-sheets.client.js';
import { createSheetExportEngine } from './sheet-export-engine.js';

const repository = createSheetExportRepository(prisma);
let sheets;
export async function runSheetExports() {
  const enabled = process.env.CRM_SHEET_EXPORTS_ENABLED === 'true';
  if (enabled) sheets ??= createGoogleSheetsClient();
  return createSheetExportEngine({ repository, sheets, enabled })();
}
