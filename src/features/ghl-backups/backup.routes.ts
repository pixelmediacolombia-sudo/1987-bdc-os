import { Router } from 'express';
import type { Pool } from 'pg';
import { ghlBackupAccess } from './backup-access.middleware';
import { GhlBackupController } from './backup.controller';

export function createGhlBackupRouter(pool: Pool): Router {
  const router = Router();
  const controller = new GhlBackupController(pool);

  router.use('/dealer/ghl-backups', ghlBackupAccess(pool));
  router.get('/dealer/ghl-backups', controller.listBackups);
  router.post('/dealer/ghl-backups', controller.saveBackup);
  router.get('/dealer/ghl-backups/:id/download', controller.downloadBackup);
  router.post('/dealer/ghl-backups/:id/restore-check', controller.checkRestore);
  router.get('/dealer/ghl-backups/imports', controller.listImports);
  router.get('/dealer/ghl-backups/imports/:id', controller.getImport);
  router.post('/dealer/ghl-backups/:id/import-preview', controller.previewImport);
  router.post('/dealer/ghl-backups/:id/import', controller.executeImport);
  router.post('/dealer/ghl-backups/imports/:id/rollback', controller.rollbackImport);

  return router;
}
