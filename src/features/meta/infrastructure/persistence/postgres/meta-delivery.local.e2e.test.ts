import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import express from "express";
import { Pool } from "pg";
import { PostgresMetaDeliveryRepository } from "./postgres-meta-delivery.repository";
import { PostgresMetaMessagingConnectionRepository } from "./postgres-meta-messaging-connection.repository";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";
import { MetaWebhookController } from "@/features/meta/presentation/http/meta-webhook.controller";
import { createMetaWebhookRouter } from "@/features/meta/presentation/http/meta-webhook.routes";
import { PostgresWebhookRepository } from "@/modules/webhooks/infrastructure/persistence/postgres/postgres-webhook.repository";
import { ProcessInboundWebhookUseCase } from "@/modules/webhooks/application/process-inbound-webhook.use-case";
import { MetaOutboundMessageProvider } from "@/features/meta/infrastructure/meta-outbound-message.provider";
import { MetaGraphApiClient } from "@/features/meta/infrastructure/meta-graph-api.client";

const enabled = process.env.APX_G03_LOCAL_E2E === "1";
test(
  "APX-G03: signed three-channel inbound/outbound, early/out-of-order receipts, attachment metadata and tenant isolation",
  { skip: !enabled },
  async (context) => {
    if (
      process.env.NODE_ENV !== "development" ||
      !process.env.DATABASE_MIGRATION_URL?.includes("@postgres:")
    )
      throw new Error("Only the local Docker fixture database is allowed");
    const fixture = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL });
    const runtime = new Pool({ connectionString: process.env.DATABASE_URL });
    const tenantId = randomUUID(),
      suffix = randomUUID(),
      page = `g03-page-${suffix}`,
      ig = `g03-ig-${suffix}`,
      phone = `g03-phone-${suffix}`;
    const recipient = "qa-buyer",
      secret = "local-contract-test-secret",
      now = Date.now(),
      seconds = Math.floor(now / 1000);
    const captured: Array<{ url: string; authorization?: string; body: any }> = [];
    const graph = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        captured.push({ url: req.url ?? "", authorization: req.headers.authorization, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            body.messaging_product
              ? { messages: [{ id: "out-wa" }] }
              : { message_id: body.recipient.id === "ig-buyer" ? "out-ig" : "out-fb" },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => graph.listen(0, "127.0.0.1", resolve));
    const graphAddress = graph.address();
    assert.ok(graphAddress && typeof graphAddress === "object");
    const connections = new PostgresMetaMessagingConnectionRepository(
      runtime,
      new Aes256GcmTokenCryptor(process.env.ENCRYPTION_SECRET!),
    );
    const receipts = new PostgresMetaDeliveryRepository(runtime);
    const processor = new ProcessInboundWebhookUseCase(
      new PostgresWebhookRepository(runtime),
      { add: async () => undefined } as never,
      undefined,
      undefined,
      { info: () => undefined, error: () => undefined },
    );
    const queue = {
      enqueue: async (_raw: Buffer, _sig: string, task?: () => Promise<void>) => {
        await task?.();
        return true;
      },
      start: async () => undefined,
      stop: async () => undefined,
    };
    const controller = new MetaWebhookController(
      processor,
      queue as never,
      "verify-test",
      receipts,
    );
    const app = express();
    app.use("/webhooks/meta", createMetaWebhookRouter(controller, secret));
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const url = `http://127.0.0.1:${address.port}/webhooks/meta`;
    context.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => graph.close(() => resolve()));
      await fixture.query("DELETE FROM public.tenants WHERE dealer_id=$1", [tenantId]);
      await runtime.end();
      await fixture.end();
    });
    await fixture.query(
      `INSERT INTO public.tenants(dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled) VALUES($1,'APX-G03 temporary contract QA','America/Bogota','shared_dealer_v1','active',false,false,false)`,
      [tenantId],
    );
    await connections.save({
      tenantId,
      facebookPageId: page,
      instagramBusinessId: ig,
      whatsappPhoneNumberId: phone,
      pageAccessToken: "qa-page-token",
      whatsappAccessToken: "qa-wa-token",
      grantedScopes: [
        "pages_messaging",
        "instagram_manage_messages",
        "whatsapp_business_messaging",
      ],
    });
    const post = async (payload: unknown, valid = true) => {
      const raw = Buffer.from(JSON.stringify(payload));
      return fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": valid
            ? `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`
            : "sha256=bad",
        },
        body: raw,
      });
    };
    for (const [object, asset, buyer] of [
      ["page", page, recipient],
      ["instagram", ig, "ig-buyer"],
    ] as const) {
      const payload = {
        object,
        entry: [
          {
            id: asset,
            messaging: [
              {
                sender: { id: buyer },
                recipient: { id: asset },
                timestamp: now,
                message: {
                  mid: "same-mid",
                  text: "  English / Español\nLiteral  ",
                  attachments: [
                    {
                      type: "audio",
                      payload: {
                        url: "https://not-configured.example/audio",
                        mime_type: "audio/ogg",
                      },
                    },
                  ],
                },
              },
            ],
          },
        ],
      };
      assert.equal((await post(payload, false)).status, 401);
      assert.equal((await post(payload)).status, 200);
      assert.equal((await post(payload)).status, 200);
    }
    const wa = {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba",
          changes: [
            {
              value: {
                metadata: { phone_number_id: phone },
                messages: [
                  {
                    id: "same-mid",
                    from: recipient,
                    timestamp: String(seconds),
                    type: "image",
                    image: {
                      id: "media-a",
                      mime_type: "image/jpeg",
                      caption: "  English / Español\nLiteral  ",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    assert.equal((await post(wa)).status, 200);
    assert.equal((await post(wa)).status, 200);
    const incoming = (
      await fixture.query(
        `SELECT m.*,cv.channel FROM public.messages m JOIN public.conversations cv ON cv.id=m.conversation_id WHERE m.tenant_id=$1 ORDER BY cv.channel`,
        [tenantId],
      )
    ).rows;
    assert.equal(incoming.length, 3);
    assert.equal(new Set(incoming.map((r) => r.conversation_id)).size, 3);
    assert.equal(
      incoming.every((r) => r.content === "  English / Español\nLiteral  "),
      true,
    );
    const waRow = incoming.find((r) => r.channel === "whatsapp");
    assert.equal(waRow.provider_attachments[0].providerMediaId, "media-a");
    assert.equal(new Date(waRow.created_at).getTime(), seconds * 1000);
    assert.equal(
      Number(
        (
          await fixture.query("SELECT count(*) FROM public.raw_webhooks WHERE tenant_id=$1", [
            tenantId,
          ])
        ).rows[0].count,
      ),
      3,
    );
    const outbound = new MetaOutboundMessageProvider(
      connections,
      new MetaGraphApiClient(`http://127.0.0.1:${graphAddress.port}`, "v27.0"),
    );
    for (const [channel, asset, buyer, mid] of [
      ["FB", page, recipient, "out-fb"],
      ["IG", ig, "ig-buyer", "out-ig"],
      ["WhatsApp", phone, recipient, "out-wa"],
    ] as const) {
      const cv = incoming.find((r) => r.provider_account_id === asset).conversation_id;
      const messageId = randomUUID();
      await fixture.query(
        `INSERT INTO public.messages(id,tenant_id,conversation_id,direction,sender_type,content,status,created_at) VALUES($1,$2,$3,'outbound','agent','Local contract QA','pending',$4)`,
        [messageId, tenantId, cv, new Date(now - 60000)],
      );
      const result = await outbound.send({
        tenantId,
        contactId: buyer,
        channel,
        content: "  Exact\nreply  ",
        semanticHash: mid,
      });
      assert.equal(result.providerAccountId, asset);
      assert.equal(result.providerMessageId, mid);
      // Signed receipt arrives before the Graph acknowledgment is committed.
      const receipt =
        channel === "WhatsApp"
          ? {
              object: "whatsapp_business_account",
              entry: [
                {
                  changes: [
                    {
                      value: {
                        metadata: { phone_number_id: asset },
                        statuses: [
                          {
                            id: mid,
                            recipient_id: buyer,
                            timestamp: String(seconds),
                            status: "read",
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            }
          : {
              object: channel === "IG" ? "instagram" : "page",
              entry: [
                {
                  id: asset,
                  messaging: [
                    {
                      sender: { id: buyer },
                      timestamp: now,
                      read: channel === "IG" ? { mid } : { watermark: now },
                    },
                  ],
                },
              ],
            };
      assert.equal((await post(receipt)).status, 200);
      assert.equal((await post(receipt)).status, 200);
      await fixture.query(
        `UPDATE public.messages SET external_id=$2,provider_message_id=$2,provider_account_id=$3,provider_recipient_id=$4,status='sent' WHERE id=$1`,
        [messageId, mid, asset, buyer],
      );
      if (channel === "FB") {
        const unproven = (
          await fixture.query("SELECT delivery_status FROM public.messages WHERE id=$1", [
            messageId,
          ])
        ).rows[0];
        assert.equal(
          unproven.delivery_status,
          null,
          "A read watermark never guesses delivery from the local reservation clock",
        );
        assert.equal(
          (
            await post({
              object: "page",
              entry: [
                {
                  id: asset,
                  messaging: [
                    {
                      sender: { id: buyer },
                      timestamp: now,
                      delivery: { mids: [mid], watermark: now - 500 },
                    },
                  ],
                },
              ],
            })
          ).status,
          200,
        );
      } else
        await receipts.record({
          accountId: asset,
          channel: channel === "IG" ? "ig" : "whatsapp",
          recipientId: buyer,
          messageId: mid,
          status: "delivered",
          occurredAt: new Date(now - 1000).toISOString(),
        });
      const saved = (
        await fixture.query("SELECT status,delivery_status FROM public.messages WHERE id=$1", [
          messageId,
        ])
      ).rows[0];
      assert.deepEqual(saved, { status: "sent", delivery_status: "read" });
      await receipts.record({
        accountId: asset,
        channel: channel === "FB" ? "fb" : channel === "IG" ? "ig" : "whatsapp",
        recipientId: "different-buyer",
        messageId: mid,
        status: "failed",
        occurredAt: new Date(now).toISOString(),
        errorCode: "131047",
      });
      assert.equal(
        (
          await fixture.query("SELECT delivery_status FROM public.messages WHERE id=$1", [
            messageId,
          ])
        ).rows[0].delivery_status,
        "read",
      );
    }
    assert.equal(captured.length, 3);
    assert.equal(
      captured.every((r) => !r.url.includes("access_token")),
      true,
    );
    assert.equal(
      captured.every((r) => r.authorization?.startsWith("Bearer qa-")),
      true,
    );
    assert.equal(captured[2]?.body.to, recipient);
    assert.equal(captured[2]?.body.recipient, undefined);
    assert.equal(captured[2]?.body.text.body, "  Exact\nreply  ");
    assert.equal(
      Number(
        (await runtime.query("SELECT count(*) FROM public.meta_message_receipts")).rows[0].count,
      ),
      0,
      "RLS hides receipt data without a tenant",
    );
    await assert.rejects(
      receipts.record({
        accountId: page,
        channel: "whatsapp",
        recipientId: recipient,
        messageId: "forged",
        status: "read",
        occurredAt: new Date(now).toISOString(),
      }),
      /does not match/,
    );
    assert.equal(
      Number(
        (
          await fixture.query(
            "SELECT count(*) FROM public.meta_message_receipts WHERE tenant_id=$1 AND status='read'",
            [tenantId],
          )
        ).rows[0].count,
      ),
      3,
      "duplicate signed receipts are idempotent",
    );
    context.diagnostic(
      "All Graph requests stayed on a local HTTP test server; no real Meta delivery is claimed.",
    );
  },
);
