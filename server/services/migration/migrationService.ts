/**
 * MyShop migration package — service facade used by the routes: export (all editions), preview, post, history, reconciliation (Standalone only).
 */
import { readEdition } from '../../config/edition.js';
import { getMigrationExportService } from './migrationExport.js';
import { analyse, type Analysis } from './migrationAnalysis.js';
import { PackageInvalid, readPackage } from './packageFormat.js';
import { loadStaged, StagingError } from './migrationStaging.js';
import { getDatabaseService } from '../databaseService.js';
import type { Decisions } from './migrationAnalysis.js';

export class MigrationRefused extends Error {
  constructor(public code: string, message: string, public statusCode = 409, public extra: Record<string, unknown> = {}) {
    super(message);
  }
}

export function assertStandalone(): void {
  if (readEdition() === 'cloud') throw new MigrationRefused('MIGRATION_IMPORT_OFFLINE_ONLY', 'A migration package is imported on the shop PC (Simple or the Network main PC). Cloud only creates the package.', 404);
}

export class MigrationService {
  exportPackage(tenantId: string) {
    return getMigrationExportService().exportPackage(tenantId);
  }

  /** Validate an uploaded (staged) package against this shop and describe what posting would do. Writes nothing. */
  async preview(tenantId: string, stagingId: string): Promise<{ stagingId: string; analysis: Analysis }> {
    assertStandalone();
    const buf = this.load(tenantId, stagingId);
    const parsed = this.parse(buf);
    const { analysis } = await analyse(tenantId, parsed);
    return { stagingId, analysis };
  }

  /** Post a previewed package: all or nothing (see migrationPost.ts). */
  async post(tenantId: string, actor: { id: string; name?: string }, input: { stagingId: string; decisions?: Decisions }) {
    assertStandalone();
    const { postPackage } = await import('./migrationPost.js');
    return postPackage(tenantId, actor, input);
  }

  /** The packages posted on this PC, newest first (without their full reports). */
  async listPackages(tenantId: string) {
    assertStandalone();
    return getDatabaseService().query(
      `SELECT package_id, content_hash, source_shop, source_edition, exported_at, posted_at, posted_by, backup_filename, counts, totals, result
       FROM migration_packages WHERE tenant_id = $1 ORDER BY posted_at DESC`,
      [tenantId]
    );
  }

  async getPackage(tenantId: string, packageId: string) {
    assertStandalone();
    const r = (await getDatabaseService().query(`SELECT * FROM migration_packages WHERE tenant_id = $1 AND package_id = $2`, [tenantId, packageId]))[0];
    if (!r) throw new MigrationRefused('PACKAGE_NOT_FOUND', 'No such migration package was posted on this PC.', 404);
    return r;
  }

  load(tenantId: string, stagingId: string): Buffer {
    try {
      return loadStaged(tenantId, stagingId);
    } catch (e) {
      if (e instanceof StagingError) throw new MigrationRefused(e.code, e.message, e.status);
      throw e;
    }
  }

  parse(buf: Buffer) {
    try {
      return readPackage(buf);
    } catch (e) {
      if (e instanceof PackageInvalid) throw new MigrationRefused(e.code, e.message, 400, { problems: e.problems });
      throw e;
    }
  }
}

let instance: MigrationService | null = null;
export function getMigrationService(): MigrationService {
  return (instance ??= new MigrationService());
}
