import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import prisma from '../src/lib/prisma.js';
import { createSheetExportRepository } from '../src/services/sheet-export.repository.js';
import { exportErrorCode } from '../src/services/sheet-export-engine.js';
import { DEFAULT_EXPORT_COLUMNS, EXPORT_FIELDS, sheetDataset, validateSheetExport } from '../src/lib/sheet-export.js';
import { conversionDatasets } from '../src/lib/sheet-conversions.js';

const [command, ...args] = process.argv.slice(2);
const repository = createSheetExportRepository(prisma);
try {
  if (command === 'fields') {
    console.log(JSON.stringify({ version: 1, fields: EXPORT_FIELDS, defaultColumns: DEFAULT_EXPORT_COLUMNS }, null, 2));
  } else if (command === 'configure') {
    if (args.length !== 1) throw new Error('INVALID_EXPORT_COMMAND');
    const input = JSON.parse(await readFile(args[0], 'utf8'));
    const config = await repository.saveConfiguration(input);
    console.log(JSON.stringify({ id: config.id, enabled: config.enabled, status: 'configured' }));
  } else if (command === 'conversions-seed') {
    if (args.length !== 2) throw new Error('INVALID_EXPORT_COMMAND');
    const input = JSON.parse(await readFile(args[1], 'utf8'));
    console.log(JSON.stringify({ id: args[0], ...await repository.seedConversions(args[0], input) }));
  } else if (command === 'preview' || command === 'conversions-preview') {
    // File previews work before registration/migration and without sheet credentials.
    const [source, outputFlag, outputPath] = args;
    if (!source || (args.length !== 1 && (args.length !== 3 || outputFlag !== '--output'))) throw new Error('INVALID_EXPORT_COMMAND');
    const input = source.startsWith('--config=')
      ? JSON.parse(await readFile(source.slice('--config='.length), 'utf8')) : await repository.configuration(source);
    const config = validateSheetExport(input, { destinationRequired: false });
    if (command === 'conversions-preview') {
      if (!config.options.conversions) throw new Error('INVALID_EXPORT_CONVERSIONS');
      const { state, syncedAt } = await repository.conversionSnapshot(config, null, new Date(), { preview: true });
      const feeds = conversionDatasets(state, config.options.conversions);
      if (outputPath) await writeFile(outputPath, JSON.stringify(feeds, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ id: config.id, upload: feeds[0].rows.length, retractions: feeds[1].rows.length, syncedAt }));
    } else {
      const dataset = sheetDataset(config, await repository.snapshot(config));
      if (outputPath) await writeFile(outputPath, JSON.stringify(dataset, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ id: config.id, matched: dataset.rows.length, columns: dataset.columns,
        source: dataset.source, ...(outputPath ? { output: outputPath } : {}) }));
    }
  } else throw new Error('INVALID_EXPORT_COMMAND');
} catch (error) {
  console.error(JSON.stringify({ error: exportErrorCode(error) }));
  process.exitCode = 1;
} finally { await prisma.$disconnect(); }
