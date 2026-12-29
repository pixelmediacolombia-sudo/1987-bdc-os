import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pool, PoolClient } from "pg";
import { loadMetaCapiEnvConfig } from "@/modules/control/infrastructure/meta-capi.config";
import { PostgresQualificationSignalRepository } from "@/modules/control/infrastructure/persistence/postgres/postgres-qualification-signal.repository";
import { QualificationSignalWorker } from "@/modules/control/infrastructure/qualification-signal.worker";
import type { MetaCapiProvider } from "@/modules/control/infrastructure/meta-capi.provider";
import { Aes256GcmTokenCryptor } from "@/modules/security/infrastructure/aes256-gcm-token.cryptor";

test("synthetic tenant reconciliation flags shared credentials without returning secret values", () => {
  const config = loadMetaCapiEnvConfig({
    META_CAPI_DEALERS_JSON: JSON.stringify({
      "00000000-0000-4000-8000-00000000000a": {
        datasetId: "dataset-a",
        accessToken: "synthetic-shared-token",
      },
      "00000000-0000-4000-8000-00000000000b": {
        datasetId: "dataset-b",
        accessToken: "synthetic-shared-token",
      },
    }),
  });
  const audit = config.dealers.map((dealer) => ({
    tenantId: dealer.tenantId,
    datasetConfigured: Boolean(dealer.datasetId),
    credentialConfigured: Boolean(dealer.accessToken),
    sharedCredential: config.dealers.some(
      (other) => other.tenantId !== dealer.tenantId && other.accessToken === dealer.accessToken,
    ),
    sharedDataset: config.dealers.some(
      (other) => other.tenantId !== dealer.tenantId && other.datasetId === dealer.datasetId,
    ),
  }));

  assert.deepEqual(audit, [
    {
      tenantId: "00000000-0000-4000-8000-00000000000a",
      datasetConfigured: true,
      credentialConfigured: true,
      sharedCredential: true,
      sharedDataset: false,
    },
    {
      tenantId: "00000000-0000-4000-8000-00000000000b",
      datasetConfigured: true,
      credentialConfigured: true,
      sharedCredential: true,
      sharedDataset: false,
    },
  ]);
  assert.equal(JSON.stringify(audit).includes("synthetic-shared-token"), false);
});

test("synthetic CAPI run keeps tenant datasets and encrypted credentials isolated without network calls or secret logs", async () => {
  const tenantA = "00000000-0000-4000-8000-00000000000a";
  const tenantB = "00000000-0000-4000-8000-00000000000b";
  const tokenA = "synthetic-env-token-a";
  const tokenB = "synthetic-encrypted-token-b";
  const datasetA = "synthetic-dataset-a";
  const datasetB = "synthetic-dataset-b";
  const cryptor = new Aes256GcmTokenCryptor(
    "synthetic CAPI encryption key with at least thirty two bytes",
  );
  const encryptedTokenB = cryptor.encrypt(tokenB);
  assert.notEqual(encryptedTokenB, tokenB);
  assert.equal(encryptedTokenB.includes(tokenB), false);

  type Candidate = {
    tenantId: string;
    id: string;
    event_id: string;
    event_name: string;
    payload_sent: Record<string, unknown>;
    meta_dataset_id: string | null;
    encrypted_meta_access_token: string | null;
    meta_test_event_code: string | null;
    meta_capi_enabled: boolean;
  };
  const candidates = new Map<string, Candidate>([
    [
      tenantA,
      {
        tenantId: tenantA,
        id: "synthetic-event-a",
        event_id: "synthetic-event-a",
        event_name: "LeadSubmitted",
        payload_sent: {
          data: [{ event_name: "LeadSubmitted", action_source: "business_messaging" }],
        },
        meta_dataset_id: null,
        encrypted_meta_access_token: null,
        meta_test_event_code: null,
        meta_capi_enabled: true,
      },
    ],
    [
      tenantB,
      {
        tenantId: tenantB,
        id: "synthetic-event-b",
        event_id: "synthetic-event-b",
        event_name: "LeadSubmitted",
        payload_sent: {
          data: [{ event_name: "LeadSubmitted", action_source: "business_messaging" }],
        },
        meta_dataset_id: datasetB,
        encrypted_meta_access_token: encryptedTokenB,
        meta_test_event_code: null,
        meta_capi_enabled: true,
      },
    ],
  ]);
  const candidateTenants: string[] = [];
  const sentTenants: string[] = [];
  let activeTenant: string | undefined;

  const client = {
    query: async (sql: string, values?: unknown[]) => {
      if (sql.includes("set_config('app.tenant_id'")) {
        activeTenant = String(values?.[0]);
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM public.capi_events AS e")) {
        const requestedTenant = String(values?.[0]);
        assert.equal(requestedTenant, activeTenant, "claims must use the active tenant scope");
        candidateTenants.push(requestedTenant);
        const candidate = candidates.get(requestedTenant);
        return { rows: candidate ? [candidate] : [], rowCount: candidate ? 1 : 0 };
      }
      if (sql.includes("SET claim_token = $2")) {
        const candidate = [...candidates.values()].find((row) => row.id === String(values?.[0]));
        assert.ok(candidate);
        assert.equal(candidate.tenantId, activeTenant, "a claim cannot cross tenant boundaries");
        return { rows: [candidate], rowCount: 1 };
      }
      if (sql.includes("SET status = 'sent'")) {
        const requestedTenant = String(values?.[0]);
        assert.equal(requestedTenant, activeTenant, "delivery updates must retain tenant scope");
        sentTenants.push(requestedTenant);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => undefined,
  } as unknown as PoolClient;
  const pool = {
    query: async (sql: string) => {
      if (!sql.includes("list_qualification_signal_dealers"))
        throw new Error("unexpected synthetic pool query");
      return { rows: [{ dealer_id: tenantA }, { dealer_id: tenantB }], rowCount: 2 };
    },
    connect: async () => client,
  } as unknown as Pool;

  const envConfig = loadMetaCapiEnvConfig({
    META_CAPI_DEALERS_JSON: JSON.stringify({
      [tenantA]: { datasetId: datasetA, accessToken: tokenA },
    }),
  });
  const repository = new PostgresQualificationSignalRepository(pool, envConfig.dealers);
  const providerCalls: Array<{ datasetId: string; accessToken: string }> = [];
  const provider = {
    send: async (input: { datasetId: string; accessToken: string }) => {
      providerCalls.push({ datasetId: input.datasetId, accessToken: input.accessToken });
      return { fbtraceId: `synthetic-trace-${providerCalls.length}` };
    },
  } as unknown as MetaCapiProvider;
  const logs: string[] = [];
  const originalInfo = console.info;
  const originalWarn = console.warn;
  console.info = (...values: unknown[]) => logs.push(values.map(String).join(" "));
  console.warn = (...values: unknown[]) => logs.push(values.map(String).join(" "));
  try {
    const worker = new QualificationSignalWorker(repository, provider, cryptor, "test", 5_000);
    await worker.runOnce();
  } finally {
    console.info = originalInfo;
    console.warn = originalWarn;
  }

  assert.deepEqual(providerCalls, [
    { datasetId: datasetA, accessToken: tokenA },
    { datasetId: datasetB, accessToken: tokenB },
  ]);
  assert.deepEqual(candidateTenants, [tenantA, tenantB]);
  assert.deepEqual(sentTenants, [tenantA, tenantB]);
  assert.equal(
    logs.some(
      (line) => line.includes(tokenA) || line.includes(tokenB) || line.includes(encryptedTokenB),
    ),
    false,
  );
});
