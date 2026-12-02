import 'dotenv/config';
import fs from 'node:fs';
import { PrismaClient } from '@prisma/client';

export async function migrateSheetExports(db) {
  return db.$transaction(async tx => {
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout='3s'");
    const existing = await tx.$queryRaw`
      SELECT obj_description(oid,'pg_class') AS marker FROM pg_class
      WHERE oid=to_regclass('public.crm_sheet_exports')`;
    if (existing.length) {
      if (!existing[0].marker?.startsWith('wareongo.crm-sheet-exports.v1:')) {
        throw new Error('UNRECOGNIZED_SHEET_EXPORT_SCHEMA');
      }
    } else {
      const sql = fs.readFileSync(new URL('../migrations/20261202_sheet_exports.sql', import.meta.url), 'utf8');
      for (const statement of sql.split('-- statement-breakpoint')) {
        if (statement.trim()) await tx.$executeRawUnsafe(statement);
      }
    }
    const [conversion] = await tx.$queryRaw`
      SELECT obj_description(oid,'pg_class') AS marker FROM pg_class
      WHERE oid=to_regclass('public.crm_sheet_conversion_state')`;
    if (conversion && !conversion.marker?.startsWith('wareongo.crm-sheet-conversions.v1:')) {
      throw new Error('UNRECOGNIZED_SHEET_CONVERSION_SCHEMA');
    }
    if (!conversion) {
      const sql = fs.readFileSync(new URL('../migrations/20261202_sheet_conversions.sql', import.meta.url), 'utf8');
      for (const statement of sql.split('-- statement-breakpoint')) {
        if (statement.trim()) await tx.$executeRawUnsafe(statement);
      }
    }
    return existing.length && conversion ? { alreadyApplied: true } : { applied: true };
  }, { timeout: 30000 });
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const db = new PrismaClient();
  migrateSheetExports(db).then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(JSON.stringify({ error: 'SHEET_EXPORT_MIGRATION_FAILED', code: error.code })); process.exitCode = 1; })
    .finally(() => db.$disconnect());
}
