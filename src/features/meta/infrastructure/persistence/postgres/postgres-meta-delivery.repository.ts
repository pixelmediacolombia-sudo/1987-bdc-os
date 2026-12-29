import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type {
  MetaDeliveryReceipt,
  MetaDeliveryReceiptPort,
} from "@/features/meta/domain/meta-delivery-receipt";

export class PostgresMetaDeliveryRepository implements MetaDeliveryReceiptPort {
  constructor(private readonly pool: Pool) {}

  async record(receipt: MetaDeliveryReceipt): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const route = await client.query("SELECT public.resolve_meta_tenant_id($1) AS tenant_id", [
        receipt.accountId,
      ]);
      const tenantId = route.rows[0]?.tenant_id;
      if (!tenantId) throw new Error("Meta receipt asset has no dealer route");
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      // Lock the connection so asset reassignment cannot race receipt ingestion.
      const connection = await client.query(
        `SELECT 1 FROM public.meta_messaging_connections WHERE tenant_id=$1 AND
        CASE $2 WHEN 'fb' THEN facebook_page_id WHEN 'ig' THEN instagram_business_id ELSE whatsapp_phone_number_id END=$3 FOR SHARE`,
        [tenantId, receipt.channel, receipt.accountId],
      );
      if (!connection.rowCount)
        throw new Error("Meta receipt channel does not match the dealer asset");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        `${tenantId}:${receipt.accountId}:${receipt.recipientId}`,
      ]);
      const key = createHash("sha256")
        .update(
          JSON.stringify([
            receipt.accountId,
            receipt.channel,
            receipt.recipientId,
            receipt.messageId ?? null,
            receipt.watermark ?? null,
            receipt.status,
            receipt.occurredAt,
            receipt.errorCode ?? null,
          ]),
        )
        .digest("hex");
      await client.query(
        `INSERT INTO public.meta_message_receipts(tenant_id,receipt_key,account_id,channel,recipient_id,provider_message_id,watermark,status,occurred_at,error_code)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,receipt_key) DO NOTHING`,
        [
          tenantId,
          key,
          receipt.accountId,
          receipt.channel,
          receipt.recipientId,
          receipt.messageId ?? null,
          receipt.watermark ?? null,
          receipt.status,
          receipt.occurredAt,
          receipt.errorCode ?? null,
        ],
      );
      await client.query(
        `UPDATE public.messages SET delivery_status=delivery_status WHERE tenant_id=$1 AND direction='outbound'
        AND provider_account_id=$2 AND provider_recipient_id=$3 AND (($4::text IS NOT NULL AND COALESCE(provider_message_id,external_id)=$4)
          OR ($4::text IS NULL AND created_at <= $5::timestamptz))`,
        [
          tenantId,
          receipt.accountId,
          receipt.recipientId,
          receipt.messageId ?? null,
          receipt.watermark ?? null,
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
