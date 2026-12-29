import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";
import type { MediaFile } from "@/modules/media/domain/conversation-media";

export class MediaConflictError extends Error {}

export class ConversationMediaRepository {
  constructor(private readonly pool: Pool) {}

  async upload(
    tenantId: string,
    conversationId: string,
    userId: string,
    id: string,
    file: MediaFile,
  ) {
    return withTenant(this.pool, tenantId, async (client) => {
      const sha = createHash("sha256").update(file.bytes).digest("hex");
      await client.query(
        `INSERT INTO public.conversation_media_files(id,tenant_id,conversation_id,origin,uploaded_by,kind,mime_type,filename,byte_length,sha256,data)
        VALUES($1,$2,$3,'outbound',$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(id) DO NOTHING`,
        [
          id,
          tenantId,
          conversationId,
          userId,
          file.kind,
          file.mimeType,
          file.filename,
          file.bytes.length,
          sha,
          file.bytes,
        ],
      );
      const row = (
        await client.query(
          `SELECT id::text,conversation_id::text,uploaded_by::text,kind,mime_type AS "mimeType",filename,byte_length AS size,sha256,stored_at AS "storedAt"
        FROM public.conversation_media_files WHERE tenant_id=$1 AND id=$2`,
          [tenantId, id],
        )
      ).rows[0];
      if (
        !row ||
        row.conversation_id !== conversationId ||
        row.uploaded_by !== userId ||
        row.sha256 !== sha ||
        row.mimeType !== file.mimeType ||
        row.filename !== file.filename
      )
        throw new MediaConflictError("El identificador de carga ya se usó para otro archivo.");
      return {
        id: row.id,
        kind: row.kind,
        mimeType: row.mimeType,
        filename: row.filename,
        size: row.size,
        sha256: row.sha256,
        storedAt: row.storedAt,
      };
    });
  }

  getAttached(tenantId: string, messageId: string, index: number) {
    return withTenant(this.pool, tenantId, async (client) => {
      const row = (
        await client.query(
          "SELECT data,mime_type,filename,sha256 FROM public.conversation_media_files WHERE tenant_id=$1 AND message_id=$2 AND attachment_index=$3",
          [tenantId, messageId, index],
        )
      ).rows[0];
      if (row)
        await client.query(
          "UPDATE public.conversation_media_archive_jobs SET state='stored',last_error=NULL,lease_token=NULL,lease_until=NULL WHERE tenant_id=$1 AND message_id=$2 AND attachment_index=$3",
          [tenantId, messageId, index],
        );
      return row;
    });
  }

  async saveReceived(
    tenantId: string,
    messageId: string,
    index: number,
    reference: unknown,
    file: MediaFile,
  ) {
    return withTenant(this.pool, tenantId, async (client) => {
      const message = (
        await client.query(
          "SELECT conversation_id,provider_attachments->$3::int AS attachment FROM public.messages WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
          [tenantId, messageId, index],
        )
      ).rows[0];
      if (!message || JSON.stringify(message.attachment) !== JSON.stringify(reference))
        throw new MediaConflictError("La referencia del adjunto cambió.");
      await client.query(
        `INSERT INTO public.conversation_media_files(tenant_id,conversation_id,message_id,attachment_index,origin,kind,mime_type,filename,byte_length,sha256,data)
        VALUES($1,$2,$3,$4,'inbound',$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,message_id,attachment_index) DO NOTHING`,
        [
          tenantId,
          message.conversation_id,
          messageId,
          index,
          file.kind,
          file.mimeType,
          file.filename,
          file.bytes.length,
          createHash("sha256").update(file.bytes).digest("hex"),
          file.bytes,
        ],
      );
      await client.query(
        "UPDATE public.conversation_media_archive_jobs SET state='stored',last_error=NULL,lease_token=NULL,lease_until=NULL WHERE tenant_id=$1 AND message_id=$2 AND attachment_index=$3",
        [tenantId, messageId, index],
      );
    });
  }

  async claim() {
    const tenants = (await this.pool.query("SELECT public.pending_media_archive_tenants() AS id"))
      .rows;
    for (const tenant of tenants) {
      const job = await withTenant(this.pool, tenant.id, async (client) => {
        const row = (
          await client.query(
            `SELECT j.message_id::text,j.attachment_index,m.provider_account_id,m.provider_attachments->j.attachment_index AS attachment
          FROM public.conversation_media_archive_jobs j JOIN public.messages m ON m.tenant_id=j.tenant_id AND m.id=j.message_id
          WHERE j.tenant_id=$1 AND j.state<>'stored' AND j.next_attempt_at<=now() AND (j.lease_until IS NULL OR j.lease_until<now())
          ORDER BY j.next_attempt_at FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
            [tenant.id],
          )
        ).rows[0];
        if (!row) return undefined;
        const token = randomUUID();
        await client.query(
          "UPDATE public.conversation_media_archive_jobs SET state='processing',attempts=attempts+1,lease_token=$4,lease_until=now()+interval '90 seconds' WHERE tenant_id=$1 AND message_id=$2 AND attachment_index=$3",
          [tenant.id, row.message_id, row.attachment_index, token],
        );
        return { ...row, tenantId: tenant.id, token };
      });
      if (job) return job;
    }
    return undefined;
  }

  async fail(job: {
    tenantId: string;
    message_id: string;
    attachment_index: number;
    token: string;
  }) {
    await withTenant(this.pool, job.tenantId, async (client) => {
      await client.query(
        `UPDATE public.conversation_media_archive_jobs SET state='failed',last_error='source_unavailable',lease_token=NULL,lease_until=NULL,
      next_attempt_at=now()+make_interval(secs=>LEAST(3600,30*power(2,LEAST(attempts,7)))::int) WHERE tenant_id=$1 AND message_id=$2 AND attachment_index=$3 AND lease_token=$4`,
        [job.tenantId, job.message_id, job.attachment_index, job.token],
      );
    });
  }
}
