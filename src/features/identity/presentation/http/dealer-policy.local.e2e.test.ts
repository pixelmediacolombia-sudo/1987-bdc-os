import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { Pool } from "pg";
import test from "node:test";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { ensureIdentityTables } from "@/features/identity/infrastructure/persistence/postgres/identity.migration";
import { ensureDealerPolicyOverrides } from "@/modules/control/infrastructure/persistence/postgres/dealer-policy-overrides.migration";

const enabled =
  process.env.DEALER_POLICY_LOCAL_E2E === "1" &&
  Boolean(process.env.DATABASE_URL && process.env.DATABASE_MIGRATION_URL);

test(
  "dealer users can edit their profile and policy without crossing dealer boundaries",
  { skip: !enabled },
  async (context) => {
    const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase())
      ? { rejectUnauthorized: false }
      : undefined;
    const fixturePool = new Pool({ connectionString: process.env.DATABASE_MIGRATION_URL, ssl });
    const apiPool = new Pool({
      connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    await ensureIdentityTables(fixturePool);
    await ensureDealerPolicyOverrides(fixturePool);
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    const userId = randomUUID();
    const advisorId = randomUUID();
    const token = randomUUID();
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const advisorToken = randomUUID();
    const advisorTokenHash = createHash("sha256").update(advisorToken).digest("hex");
    const adminToken = randomUUID();
    const adminTokenHash = createHash("sha256").update(adminToken).digest("hex");
    const adminResult = await fixturePool.query<{ id: string }>(
      "SELECT id::text FROM public.app_users WHERE account_type='admin' AND status='active' LIMIT 1",
    );
    const syntheticAdminId = adminResult.rows[0] ? undefined : randomUUID();
    if (syntheticAdminId) {
      await fixturePool.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type,status) VALUES ($1,$2,'Policy synthetic admin','admin','active')",
        [syntheticAdminId, `policy-admin-${syntheticAdminId}@local.invalid`],
      );
    }
    const adminId = adminResult.rows[0]?.id ?? syntheticAdminId!;
    const correlationId = "dealer-policy-e2e-" + randomUUID();
    const email = "dealer-policy-" + userId + "@local.invalid";
    let server: import("node:http").Server | undefined;
    try {
      await fixturePool.query(
        "INSERT INTO public.tenants (dealer_id,dealer_name,status) VALUES ($1,'Policy self-service A','active'),($2,'Policy self-service B','active')",
        [tenantA, tenantB],
      );
      await fixturePool.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type) VALUES ($1,$2,'Policy self-service user','user')",
        [userId, email],
      );
      await fixturePool.query(
        "INSERT INTO public.app_users (id,email,display_name,account_type) VALUES ($1,$2,'Policy advisor','user')",
        [advisorId, `policy-advisor-${advisorId}@local.invalid`],
      );
      await fixturePool.query(
        "INSERT INTO public.user_tenant_memberships (user_id,tenant_id,role) VALUES ($1,$2,'manager'),($3,$2,'advisor')",
        [userId, tenantA, advisorId],
      );
      await fixturePool.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '10 minutes'),($3,$4,now()+interval '10 minutes'),($5,$6,now()+interval '10 minutes')",
        [userId, tokenHash, adminId, adminTokenHash, advisorId, advisorTokenHash],
      );
      const app = express();
      app.use(
        "/auth",
        express.json({ limit: "16kb" }),
        createIdentityRouter(apiPool, { production: false }),
      );
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const base = "http://127.0.0.1:" + address.port + "/auth";
      const headers = {
        cookie: "bdc_os_session=" + token,
        "content-type": "application/json",
        "x-correlation-id": correlationId,
      };

      const profileBody = {
        email: "dealer@local.invalid",
        phone: "+1 555 0100",
        address: "Synthetic street",
        countryCode: "CO",
        website: "https://dealer.example.test",
        timezone: "America/Bogota",
        currency: "CAD",
        language: "en",
      };
      let profileResponse = await fetch(base + "/dealer/profile?dealerId=" + tenantB, { headers });
      assert.equal(profileResponse.status, 403, "a user cannot read another dealer's profile");
      profileResponse = await fetch(base + "/dealer/profile?dealerId=" + tenantB, {
        method: "PUT",
        headers,
        body: JSON.stringify(profileBody),
      });
      assert.equal(profileResponse.status, 403, "a user cannot update another dealer's profile");
      profileResponse = await fetch(base + "/dealer/profile?dealerId=" + tenantA, {
        method: "PUT",
        headers,
        body: JSON.stringify(profileBody),
      });
      assert.equal(profileResponse.status, 200, await profileResponse.clone().text());
      profileResponse = await fetch(base + "/dealer/profile?dealerId=" + tenantA, { headers });
      assert.equal(profileResponse.status, 200);
      const savedProfile = (
        (await profileResponse.json()) as {
          profile: { email: string; currency: string; language: string; timezone: string };
        }
      ).profile;
      assert.deepEqual(
        [savedProfile.email, savedProfile.currency, savedProfile.language, savedProfile.timezone],
        [profileBody.email, profileBody.currency, profileBody.language, profileBody.timezone],
      );
      const profileAudit = await fixturePool.query(
        "SELECT 1 FROM public.admin_audit_events WHERE actor_user_id=$1::uuid AND target_tenant_id=$2::uuid AND action='dealer.profile_updated'",
        [userId, tenantA],
      );
      assert.equal(
        profileAudit.rowCount,
        1,
        "the profile update is audited for the authorized dealer",
      );

      let response = await fetch(base + "/dealer/policies/" + tenantA, { headers });
      assert.equal(response.status, 200);
      const initial = (await response.json()) as {
        currentVersion: number;
        history: unknown[];
        canEdit: boolean;
      };
      assert.equal(initial.currentVersion, 0);
      assert.equal(initial.canEdit, true);
      assert.deepEqual(initial.history, []);
      const advisorHeaders = { ...headers, cookie: "bdc_os_session=" + advisorToken };
      const invitationEmail = `new-advisor-${randomUUID()}@local.invalid`;
      response = await fetch(base + "/dealer/" + tenantA + "/advisors/invitations", {
        method: "POST",
        headers: advisorHeaders,
        body: JSON.stringify({
          email: invitationEmail,
          displayName: "New advisor",
          role: "advisor",
        }),
      });
      assert.equal(response.status, 403, "advisor cannot invite another advisor");
      response = await fetch(base + "/dealer/" + tenantA + "/advisors/invitations", {
        method: "POST",
        headers,
        body: JSON.stringify({
          email: invitationEmail,
          displayName: "New advisor",
          role: "manager",
        }),
      });
      assert.equal(response.status, 400, "manager cannot grant manager role");
      response = await fetch(base + "/dealer/" + tenantA + "/advisors/invitations", {
        method: "POST",
        headers,
        body: JSON.stringify({
          email: invitationEmail,
          displayName: "New advisor",
          role: "advisor",
        }),
      });
      assert.equal(
        response.status,
        201,
        "manager may invite advisor: " + (await response.clone().text()),
      );
      assert.equal(
        (
          await fixturePool.query<{ role: string }>(
            "SELECT role FROM public.dealer_invitations WHERE tenant_id=$1 AND email=$2",
            [tenantA, invitationEmail],
          )
        ).rows[0]?.role,
        "advisor",
      );
      response = await fetch(base + "/dealer/policies/" + tenantA, { headers: advisorHeaders });
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { canEdit: boolean }).canEdit, false);
      response = await fetch(base + "/dealer/policies/" + tenantA + "/preview", {
        method: "POST",
        headers: advisorHeaders,
        body: JSON.stringify({ overrides: { responseSlaMinutes: 30 } }),
      });
      assert.equal(response.status, 403, "advisor cannot preview policy changes");
      response = await fetch(base + "/dealer/policies/" + tenantA, {
        method: "PUT",
        headers: advisorHeaders,
        body: JSON.stringify({ previewId: randomUUID() }),
      });
      assert.equal(response.status, 403, "advisor cannot publish policy changes");

      const adminHeaders = { ...headers, cookie: "bdc_os_session=" + adminToken };
      const managerEmail = `new-manager-${randomUUID()}@local.invalid`;
      response = await fetch(base + "/admin/dealers/" + tenantA + "/invitations", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ email: managerEmail, displayName: "New manager", role: "advisor" }),
      });
      assert.equal(response.status, 400, "admin invitation cannot grant advisor role");
      response = await fetch(base + "/admin/dealers/" + tenantA + "/invitations", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ email: managerEmail, displayName: "New manager", role: "manager" }),
      });
      assert.equal(
        response.status,
        201,
        "admin may invite manager: " + (await response.clone().text()),
      );
      assert.equal(
        (
          await fixturePool.query<{ role: string }>(
            "SELECT role FROM public.dealer_invitations WHERE tenant_id=$1 AND email=$2",
            [tenantA, managerEmail],
          )
        ).rows[0]?.role,
        "manager",
      );
      response = await fetch(base + "/admin/dealers/" + tenantA + "/policy/preview", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          overrides: { vehicleDownPayments: { sedan: { min: 1800, target: 2400 } } },
        }),
      });
      assert.equal(
        response.status,
        200,
        "Admin policy preview response: " + (await response.clone().text()),
      );
      const adminPreview = (await response.json()) as {
        previewId: string;
        expectedVersion: number;
      };
      assert.equal(adminPreview.expectedVersion, 0);
      response = await fetch(base + "/admin/dealers/" + tenantA + "/policy", {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ previewId: adminPreview.previewId }),
      });
      assert.equal(response.status, 200);
      assert.equal(((await response.json()) as { version: number }).version, 1);

      response = await fetch(base + "/dealer/policies/" + tenantA, { headers });
      assert.equal(response.status, 200);
      const adminSaved = (await response.json()) as {
        currentVersion: number;
        currentOverrides: { vehicleDownPayments: { sedan: { min: number; target: number } } };
        history: Array<{ version: number; created_by_name: string }>;
      };
      assert.equal(adminSaved.currentVersion, 1);
      assert.deepEqual(adminSaved.currentOverrides.vehicleDownPayments.sedan, {
        min: 1800,
        target: 2400,
      });
      assert.equal(
        adminSaved.history[0]?.created_by_name,
        (
          await fixturePool.query<{ display_name: string }>(
            "SELECT display_name FROM public.app_users WHERE id=$1",
            [adminId],
          )
        ).rows[0]?.display_name,
      );

      response = await fetch(base + "/dealer/policies/" + tenantB, { headers });
      assert.equal(response.status, 403);
      response = await fetch(base + "/admin/dealers/" + tenantA + "/policy", { headers });
      assert.equal(response.status, 403);

      response = await fetch(base + "/dealer/policies/" + tenantA + "/preview", {
        method: "POST",
        headers,
        body: JSON.stringify({
          overrides: {
            vehicleDownPayments: { sedan: { min: 2500, target: 3000 } },
            responseSlaMinutes: 45,
            bdcAbandonedAfterMinutes: 60,
            bdcEscalateAfterMinutes: 120,
          },
        }),
      });
      assert.equal(response.status, 200);
      const preview = (await response.json()) as {
        previewId: string;
        expectedVersion: number;
        proposed: {
          vehicleDownPayments: { sedan: { min: number; target: number } };
          bdcAbandonedAfterMinutes: number;
          bdcEscalateAfterMinutes: number;
        };
      };
      assert.equal(preview.expectedVersion, 1);
      assert.equal(preview.proposed.vehicleDownPayments.sedan.min, 2500);
      assert.equal(preview.proposed.vehicleDownPayments.sedan.target, 3000);
      assert.equal(preview.proposed.bdcAbandonedAfterMinutes, 60);
      assert.equal(preview.proposed.bdcEscalateAfterMinutes, 120);

      response = await fetch(base + "/dealer/policies/" + tenantA, {
        method: "PUT",
        headers,
        body: JSON.stringify({ previewId: preview.previewId }),
      });
      assert.equal(response.status, 200);
      const saved = (await response.json()) as { version: number };
      assert.equal(saved.version, 2);

      response = await fetch(base + "/dealer/policies/" + tenantA, { headers });
      assert.equal(response.status, 200);
      const restored = (await response.json()) as {
        currentVersion: number;
        currentOverrides: {
          vehicleDownPayments: { sedan: { min: number; target: number } };
          responseSlaMinutes: number;
          bdcAbandonedAfterMinutes: number;
          bdcEscalateAfterMinutes: number;
        };
        history: Array<{ version: number; created_by_name: string }>;
      };
      assert.equal(restored.currentVersion, 2);
      assert.deepEqual(restored.currentOverrides.vehicleDownPayments.sedan, {
        min: 2500,
        target: 3000,
      });
      assert.equal(restored.currentOverrides.responseSlaMinutes, 45);
      assert.equal(restored.currentOverrides.bdcAbandonedAfterMinutes, 60);
      assert.equal(restored.currentOverrides.bdcEscalateAfterMinutes, 120);
      assert.equal(restored.history[0]?.version, 2);
      assert.equal(restored.history[0]?.created_by_name, "Policy self-service user");
      assert.equal(restored.history[1]?.version, 1);
      assert.equal(
        restored.history[1]?.created_by_name,
        (
          await fixturePool.query<{ display_name: string }>(
            "SELECT display_name FROM public.app_users WHERE id=$1",
            [adminId],
          )
        ).rows[0]?.display_name,
      );
      context.diagnostic(
        "Admin policy version 1 was visible to the dealer user and persisted; dealer version 2 followed; correlation=" +
          correlationId,
      );
    } finally {
      if (server)
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve())),
        );
      await fixturePool
        .query("DELETE FROM public.app_sessions WHERE token_hash = ANY($1::text[])", [
          [tokenHash, adminTokenHash, advisorTokenHash],
        ])
        .catch(() => undefined);
      await fixturePool
        .query("DELETE FROM public.tenants WHERE dealer_id = ANY($1::uuid[])", [[tenantA, tenantB]])
        .catch(() => undefined);
      await fixturePool
        .query("DELETE FROM public.app_users WHERE id=$1", [userId])
        .catch(() => undefined);
      await fixturePool
        .query("DELETE FROM public.app_users WHERE id=$1", [advisorId])
        .catch(() => undefined);
      if (syntheticAdminId)
        await fixturePool
          .query("DELETE FROM public.app_users WHERE id=$1", [syntheticAdminId])
          .catch(() => undefined);
      await apiPool.end();
      await fixturePool.end();
    }
  },
);
