import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PrismaClient } from '../generated/prisma/index.js';
import { readCivicrmExtract } from './civicrm-extract.js';
import { applyCivicrmImport, planCivicrmImport } from './civicrm-import.js';
import {
  compareWithFiledAll,
  formatProblemsCsv,
  formatReconciliationReport,
  summarizeCedarLegacy,
  type FiledAllComparison,
} from './civicrm-reconcile.js';

/**
 * The CiviCRM history import (#191), from the command line:
 *
 *   pnpm --filter @gpo/tax-receipts-api import:civicrm -- \
 *     --extract <folder with the CSV files> --out <report folder> \
 *     [--filed-all <filed ALL csv> ...] [--actor <user email>] \
 *     [--reason "<change-log reason>"] [--apply]
 *
 * Without --apply it is a dry run: it checks the extract against Cedar and
 * writes the report, and changes nothing. With --apply it imports, then
 * reports what Cedar holds. Either way the report folder gets `report.md`
 * and `problems.csv`. See docs/tax-receipts-tool/civicrm-import.md.
 */

function args(flag: string): string[] {
  const out: string[] = [];
  process.argv.forEach((a, i) => {
    if (a === flag && process.argv[i + 1]) out.push(process.argv[i + 1]!);
  });
  return out;
}

async function readOptional(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function main(): Promise<void> {
  const extractDir = args('--extract')[0];
  const outDir = args('--out')[0] ?? './civicrm-import-report';
  if (!extractDir) throw new Error('--extract <folder> is required');
  const apply = process.argv.includes('--apply');
  const reason = args('--reason')[0] ?? `CiviCRM history import (#191) from ${path.basename(path.resolve(extractDir))}`;

  const prisma = new PrismaClient();
  try {
    const actorEmail = args('--actor')[0];
    let actorUserId: string | null = null;
    if (actorEmail) {
      const user = await prisma.user.findUnique({ where: { email: actorEmail } });
      if (!user) throw new Error(`no Cedar user with email ${actorEmail}`);
      actorUserId = user.id;
    }

    const file = (name: string) => path.join(extractDir, name);
    const [contributors, contributions, receipts, periods] = await Promise.all([
      readFile(file('contributors.csv'), 'utf8'),
      readFile(file('contributions.csv'), 'utf8'),
      readFile(file('receipts.csv'), 'utf8'),
      readOptional(file('periods.csv')),
    ]);
    const read = readCivicrmExtract({ contributors, contributions, receipts, periods });
    const plan = await planCivicrmImport(prisma, read);
    console.log(
      `extract: ${plan.extract.contributors.length} contributors, ${plan.extract.contributions.length} contributions, ` +
        `${plan.extract.receipts.length} receipts; ${plan.errors.length} errors, ${plan.warnings.length} flagged`,
    );

    let result;
    if (apply && plan.errors.length === 0) {
      result = await applyCivicrmImport(prisma, plan, { actorUserId, reason, onProgress: (m) => console.log(m) });
    }
    const cedar = result ? await summarizeCedarLegacy(prisma) : undefined;
    const filed: FiledAllComparison[] = [];
    for (const f of args('--filed-all')) {
      filed.push(await compareWithFiledAll(prisma, path.basename(f), await readFile(f, 'utf8')));
    }

    await mkdir(outDir, { recursive: true });
    await writeFile(
      path.join(outDir, 'report.md'),
      formatReconciliationReport({ plan, result, cedar, filed, generatedAt: new Date() }),
    );
    await writeFile(path.join(outDir, 'problems.csv'), formatProblemsCsv(plan));
    console.log(`report: ${path.join(outDir, 'report.md')}`);
    if (apply && plan.errors.length > 0) {
      console.error('nothing was imported: fix the errors in the report first');
      process.exitCode = 1;
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
