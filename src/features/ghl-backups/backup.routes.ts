import express from 'express';
import type { Pool } from 'pg';
import { activeSession } from '@/features/identity/presentation/http/routes/route-helpers';
import { isTenantManager } from '@/features/identity/application/tenant-membership.service';
import { withTenant } from '@/features/identity/infrastructure/persistence/postgres/tenant-transaction';
import { BackupError } from './backup-contract';
import { GhlBackupRepository } from './backup.repository';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function createGhlBackupRouter(pool: Pool) {
  const router = express.Router(), repository = new GhlBackupRepository(pool);
  router.use('/dealer/ghl-backups', async (request, response, next) => {
    try {
      response.set('Cache-Control', 'no-store');
      const user = await activeSession(pool, request);
      if (!user) { response.status(401).json({ error: 'Inicia sesión para continuar.' }); return; }
      const dealerId = typeof request.query.dealerId === 'string' ? request.query.dealerId : '';
      if (!uuid.test(dealerId) || Object.keys(request.query).some(key => key !== 'dealerId')) { response.status(400).json({ error: 'Indica un dealer válido.' }); return; }
      if (user.account_type !== 'admin' && !await isTenantManager(pool, user.id, dealerId)) { response.status(403).json({ error: 'Solo el gestor de este dealer o el administrador global puede acceder al respaldo.' }); return; }
      const isAdmin = user.account_type === 'admin';
      if (!isAdmin && (request.method !== 'GET' || request.path !== '/')) { response.status(403).json({ error: 'Solo el administrador global puede cargar, descargar o restaurar archivos de migración. El gestor tiene acceso de consulta.' }); return; }
      if (!await withTenant(pool,dealerId,async client => (await client.query("SELECT 1 FROM public.tenants WHERE dealer_id=$1 AND status='active'", [dealerId])).rowCount === 1)) { response.status(404).json({ error: 'No encontramos el dealer activo.' }); return; }
      response.locals.dealerId = dealerId; response.locals.actorId = user.id; response.locals.canManage = isAdmin; next();
    } catch { response.status(500).json({ error: 'No pudimos comprobar el acceso al respaldo.' }); }
  });
  const handle = (action: (request: express.Request, response: express.Response) => Promise<void>): express.RequestHandler => async (request,response) => {
    try { await action(request,response); } catch (error) { response.status(error instanceof BackupError ? error.status : 500).json({ error: error instanceof BackupError ? error.message : 'No pudimos procesar el respaldo. Reintenta sin modificar el archivo original.' }); }
  };
  router.get('/dealer/ghl-backups', handle(async (_request,response) => { response.json({ backups: await repository.list(response.locals.dealerId), canManage: response.locals.canManage, mode: 'local_qa', realGhlInventory: 'pending' }); }));
  router.post('/dealer/ghl-backups', handle(async (request,response) => { const result = await repository.save(response.locals.dealerId,response.locals.actorId,request.body); response.status(result.reused ? 200 : 201).json(result); }));
  router.get('/dealer/ghl-backups/:id/download', handle(async (request,response) => {
    const id = String(request.params.id); if (!uuid.test(id)) throw new BackupError('Indica un respaldo válido.');
    const bundle = await repository.bundle(response.locals.dealerId,id);
    response.set('Content-Disposition', `attachment; filename="hgs-ghl-qa-${id}.json"`).json(bundle);
  }));
  router.post('/dealer/ghl-backups/:id/restore-check', handle(async (request,response) => {
    const id = String(request.params.id); if (!uuid.test(id)) throw new BackupError('Indica un respaldo válido.');
    if (request.body?.confirm !== true || Object.keys(request.body).some(key => key !== 'confirm')) throw new BackupError('Confirma el ensayo de restauración aislada.');
    response.json(await repository.restoreCheck(response.locals.dealerId,id));
  }));
  return router;
}
