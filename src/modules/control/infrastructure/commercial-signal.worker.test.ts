import assert from "node:assert/strict";
import test from "node:test";
import { CommercialSignalWorker } from "./commercial-signal.worker";
import { QualificationDeliveryError, type MetaCapiProvider } from "./meta-capi.provider";
import { buildCommercialLeadPayload } from "@/modules/decisions/domain/meta-capi";
import type { CommercialSignalDeliveryRepository } from "./persistence/postgres/postgres-commercial-signal-delivery.repository";

for (const scenario of [
  "transport",
  "server",
  "partial_ack",
  "ack_storage",
  "rate_limit",
  "invalid",
] as const) {
  test(`APX-G08 ${scenario}: only a definite rate-limit rejection retries`, async () => {
    let claimed = false;
    let sent = 0;
    const failures: Array<{ code: string; retry: boolean }> = [];
    const delivery = {
      id: "signal-qa",
      dealerId: "dealer-qa",
      claimToken: "claim-qa",
      datasetId: "dataset-qa",
      encryptedAccessToken: "synthetic",
      payload: buildCommercialLeadPayload({
        eventId: "signal-qa",
        eventTime: new Date("2026-12-30T12:00:00Z"),
        dealer: "dealer-qa",
        contactId: "contact-qa",
        ctwaClid: "click-qa",
      }),
    };
    const repository: CommercialSignalDeliveryRepository = {
      listDealerIds: async () => ["dealer-qa"],
      claimNext: async () => {
        if (claimed) return undefined;
        claimed = true;
        return delivery;
      },
      markSent: async () => {
        if (scenario === "ack_storage") throw new Error("Database unavailable after delivery");
        sent += 1;
        return true;
      },
      markFailure: async (_delivery, code, retry) => {
        failures.push({ code, retry });
        return true;
      },
    };
    const provider = {
      send: async () => {
        if (scenario === "transport") throw new Error("Connection reset after write");
        if (scenario === "server") throw new QualificationDeliveryError("Server error", 503);
        if (scenario === "partial_ack")
          throw new QualificationDeliveryError("Partial acknowledgment", 502);
        if (scenario === "rate_limit") throw new QualificationDeliveryError("Rate limited", 429);
        if (scenario === "invalid") throw new QualificationDeliveryError("Invalid request", 400);
        return { fbtraceId: "synthetic-ack" };
      },
    } as unknown as MetaCapiProvider;
    const worker = new CommercialSignalWorker(
      repository,
      provider,
      { encrypt: (x) => x, decrypt: (x) => x },
      "test",
    );
    await worker.runOnce();
    await worker.runOnce();
    assert.equal(sent, 0);
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.retry, scenario === "rate_limit");
    if (!["rate_limit", "invalid"].includes(scenario)) {
      assert.equal(failures[0]!.code, "delivery_outcome_unknown");
    }
  });
}
