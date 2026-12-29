import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import express from "express";
import { Pool } from "pg";
import test from "node:test";
import { createIdentityRouter } from "@/features/identity/presentation/http/identity.routes";
import { ensureTenantRowLevelSecurity } from "@/features/identity/infrastructure/persistence/postgres/tenant-rls.migration";
import { ensureAdminAuditTable } from "@/features/identity/infrastructure/persistence/postgres/admin-audit.migration";
import { ensureAppointmentsTables } from "@/features/appointments/infrastructure/persistence/postgres/appointments.migration";
import { ensureInventoryTables } from "@/features/inventory/infrastructure/persistence/postgres/inventory.migration";
import { AppointmentReminderWorker } from "@/features/appointments/application/appointment-reminder.worker";
import { ensureNotificationsTable } from "@/features/notifications/infrastructure/persistence/postgres/notifications.migration";
import { ensureOpportunitiesTable } from "@/features/opportunities/infrastructure/persistence/postgres/opportunities.migration";
import { ensureRuntimeRolePrivileges } from "@/infrastructure/database/runtime-role.migration";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";

const enabled = process.env.APPOINTMENTS_E2E === "1" && Boolean(process.env.DATABASE_URL);
test(
  "local appointments enforce dealer availability, timezone, overlap and tenant isolation",
  { skip: !enabled },
  async () => {
    const ssl = ["1", "true", "yes"].includes((process.env.PGSSL ?? "").toLowerCase())
      ? { rejectUnauthorized: false }
      : undefined;
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl });
    const apiPool = new Pool({
      connectionString: process.env.RUNTIME_DATABASE_URL ?? process.env.DATABASE_URL,
      ssl,
      ...(process.env.RUNTIME_DATABASE_URL ? {} : { options: "-c role=bdc" }),
    });
    const migrationPool = new Pool({
      connectionString: process.env.DATABASE_MIGRATION_URL ?? process.env.DATABASE_URL,
      ssl,
    });
    await ensureAdminAuditTable(migrationPool);
    await ensureOpportunitiesTable(migrationPool);
    await ensureAppointmentsTables(migrationPool);
    await ensureInventoryTables(migrationPool);
    await ensureNotificationsTable(migrationPool);
    await ensureTenantRowLevelSecurity(migrationPool);
    await ensureRuntimeRolePrivileges(migrationPool);
    await migrationPool.end();
    const fixture = await pool.connect();
    const tenantIds = [randomUUID(), randomUUID()];
    const userIds: string[] = [];
    const contactIds = tenantIds.map(() => randomUUID());
    const tokens = tenantIds.map(() => randomBytes(32).toString("base64url"));
    const hashes = tokens.map((token) => createHash("sha256").update(token).digest("hex"));
    const refs = ["create", "create-b", "collision", "cancel", "restore", "hours", "cross"].map(
      (label) => `crm04-${label}-${randomUUID()}`,
    );
    const app = express();
    app.use(express.json());
    app.use("/auth", createIdentityRouter(apiPool, { production: false }));
    let server: ReturnType<typeof app.listen> | undefined;
    const request = (port: number, token: string, path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        ...init,
        headers: {
          cookie: `bdc_os_session=${token}`,
          ...(init.body ? { "content-type": "application/json" } : {}),
          ...init.headers,
        },
      });
    try {
      const users = await Promise.all(
        tenantIds.map((_, i) =>
          fixture.query<{ id: string }>(
            "INSERT INTO public.app_users (email,display_name,account_type,status) VALUES ($1,$2,'user','active') RETURNING id::text AS id",
            [`crm04-${randomUUID()}@example.test`, `CRM04 Dealer ${i + 1}`],
          ),
        ),
      );
      userIds.push(...users.map((result) => result.rows[0]!.id));
      for (const [i, tenantId] of tenantIds.entries()) {
        await fixture.query("BEGIN");
        await fixture.query("SET LOCAL ROLE bdc");
        await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
        await fixture.query(
          "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status,sofia_enabled,qualification_flow_enabled,qualification_signal_enabled) VALUES ($1,$2,$3,'crm04-e2e','active',false,false,false)",
          [tenantId, `CRM04 E2E Dealer ${i + 1}`, i === 0 ? "America/New_York" : "America/Bogota"],
        );
        await fixture.query(
          "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,phone,preferred_language,consent_state) VALUES ($1,$2,$3,$4,'+1 555 0104','es','unknown')",
          [contactIds[i], tenantId, `manual:${contactIds[i]}`, `CRM04 Contact ${i + 1}`],
        );
        await fixture.query(
          "INSERT INTO public.user_tenant_memberships (user_id,tenant_id) VALUES ($1,$2)",
          [userIds[i], tenantId],
        );
        await fixture.query("COMMIT");
        await fixture.query(
          "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '15 minutes')",
          [userIds[i], hashes[i]],
        );
      }
      server = app.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const port = address.port;
      const hoursResponse = await request(
        port,
        tokens[0]!,
        `/auth/calendar/availability?dealerId=${tenantIds[0]}`,
      );
      assert.equal(hoursResponse.status, 200);
      const hoursBody = (await hoursResponse.json()) as {
        availability: Array<{
          weekday: number;
          isAvailable: boolean;
          opensAt: string | null;
          closesAt: string | null;
        }>;
        timeZone: string;
      };
      assert.equal(hoursBody.timeZone, "America/New_York");
      assert.equal(hoursBody.availability.length, 7);
      assert.equal(
        hoursBody.availability.find((day) => day.weekday === 1)?.opensAt?.slice(0, 5),
        "09:00",
      );
      const bogotaHoursResponse = await request(
        port,
        tokens[1]!,
        "/auth/calendar/availability?dealerId=" + tenantIds[1],
      );
      assert.equal(bogotaHoursResponse.status, 200);
      const bogotaHoursBody = (await bogotaHoursResponse.json()) as { timeZone: string };
      assert.equal(bogotaHoursBody.timeZone, "America/Bogota");
      const payload = {
        dealerId: tenantIds[0],
        title: "Prueba de manejo CRM04",
        contactId: contactIds[0],
        assignedUserId: userIds[0],
        startsAtLocal: "2026-12-07T09:00",
        endsAtLocal: "2026-12-07T10:00",
        reminderMinutes: 15,
      };
      const createdResponse = await request(port, tokens[0]!, "/auth/appointments", {
        method: "POST",
        headers: { "x-correlation-id": refs[0]! },
        body: JSON.stringify(payload),
      });
      assert.equal(createdResponse.status, 201);
      const created = (await createdResponse.json()) as {
        appointment: {
          id: string;
          startsAt: string;
          endsAt: string;
          reminderAt: string;
          status: string;
        };
      };
      assert.deepEqual(
        [created.appointment.startsAt, created.appointment.endsAt, created.appointment.status],
        ["2026-12-07T14:00:00.000Z", "2026-12-07T15:00:00.000Z", "scheduled"],
      );
      assert.equal(created.appointment.reminderAt, "2026-12-07T13:45:00.000Z");
      const appointmentUrl =
        "/auth/appointments/" + created.appointment.id + "?dealerId=" + tenantIds[0];
      const arrivalUrl =
        "/auth/appointments/" + created.appointment.id + "/arrival?dealerId=" + tenantIds[0];
      const arrival = await request(port, tokens[0]!, arrivalUrl, {
        method: "POST",
        body: JSON.stringify({ reference: "recepcion-qa" }),
      });
      assert.equal(arrival.status, 201);
      const arrivalBody = (await arrival.json()) as {
        appointment: { arrivalAt: string; arrivalSource: string; arrivalReference: string };
      };
      assert.equal(arrivalBody.appointment.arrivalSource, "manual");
      assert.equal(arrivalBody.appointment.arrivalReference, "recepcion-qa");
      assert.ok(arrivalBody.appointment.arrivalAt);
      assert.equal(
        (await request(port, tokens[0]!, arrivalUrl, { method: "POST", body: JSON.stringify({}) }))
          .status,
        409,
      );
      assert.equal(
        (await request(port, tokens[1]!, arrivalUrl, { method: "POST", body: JSON.stringify({}) }))
          .status,
        403,
      );
      assert.equal(
        (
          await request(
            port,
            tokens[0]!,
            "/auth/appointments/" + created.appointment.id + "/sale?dealerId=" + tenantIds[0],
            { method: "POST", body: JSON.stringify({ reference: "DMS-1" }) },
          )
        ).status,
        409,
      );
      const vin = "1HGCM82633A004352";
      await fixture.query("BEGIN");
      await fixture.query("SET LOCAL ROLE bdc");
      await fixture.query("SELECT set_config('app.tenant_id',$1,true)", [tenantIds[0]]);
      await fixture.query(
        "INSERT INTO public.inventory_sources (tenant_id,source_id,state,last_confirmed_at) VALUES ($1,'qa','active',now())",
        [tenantIds[0]],
      );
      await fixture.query(
        "INSERT INTO public.inventory_units (tenant_id,source_id,vin,branch_code,stock_number,year,make,model,condition,price_cents,currency,mileage,status,source_updated_at,content_hash,row_version,confirmed_version,confirmed_at) VALUES ($1,'qa',$2,'QA','QA-1',2026,'Honda','Civic','used',1500000,'USD',1000,'available',now(),$3,1,1,now())",
        [tenantIds[0], vin, "a".repeat(64)],
      );
      await fixture.query("COMMIT");
      const linked = await request(port, tokens[0]!, "/auth/appointments", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          title: "Cita con VIN",
          vehicleVin: vin,
          startsAtLocal: "2026-12-07T10:00",
          endsAtLocal: "2026-12-07T11:00",
        }),
      });
      assert.equal(linked.status, 201);
      const linkedBody = (await linked.json()) as {
        appointment: { id: string; vehicleVin: string };
      };
      assert.equal(linkedBody.appointment.vehicleVin, vin);
      const linkedSaleUrl =
        "/auth/appointments/" + linkedBody.appointment.id + "/sale?dealerId=" + tenantIds[0];
      const sale = await request(port, tokens[0]!, linkedSaleUrl, {
        method: "POST",
        body: JSON.stringify({ reference: "DMS-QA-123" }),
      });
      assert.equal(sale.status, 201);
      const saleBody = (await sale.json()) as {
        appointment: { saleFolio: string; saleSource: string; saleAt: string };
      };
      assert.deepEqual(
        [saleBody.appointment.saleFolio, saleBody.appointment.saleSource],
        ["DMS-QA-123", "manual"],
      );
      assert.ok(saleBody.appointment.saleAt);
      assert.equal(
        (
          await request(port, tokens[0]!, linkedSaleUrl, {
            method: "POST",
            body: JSON.stringify({ reference: "DMS-QA-123" }),
          })
        ).status,
        409,
      );
      const secondLinked = await request(port, tokens[0]!, "/auth/appointments", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          title: "Segunda cita con VIN",
          vehicleVin: vin,
          startsAtLocal: "2026-12-07T11:00",
          endsAtLocal: "2026-12-07T12:00",
        }),
      });
      assert.equal(secondLinked.status, 201);
      const secondLinkedBody = (await secondLinked.json()) as { appointment: { id: string } };
      const repeatedFolio = await request(
        port,
        tokens[0]!,
        "/auth/appointments/" + secondLinkedBody.appointment.id + "/sale?dealerId=" + tenantIds[0],
        { method: "POST", body: JSON.stringify({ reference: "DMS-QA-123" }) },
      );
      assert.equal(repeatedFolio.status, 409);
      assert.equal(
        (
          await request(
            port,
            tokens[0]!,
            "/auth/appointments/" + linkedBody.appointment.id + "?dealerId=" + tenantIds[0],
            { method: "PATCH", body: JSON.stringify({ vehicleVin: null }) },
          )
        ).status,
        409,
      );
      const persisted = await request(
        port,
        tokens[0]!,
        "/auth/appointments?dealerId=" +
          tenantIds[0] +
          "&from=2026-12-07T00:00:00.000Z&to=2026-12-08T00:00:00.000Z",
      );
      assert.equal(persisted.status, 200);
      const persistedBody = (await persisted.json()) as {
        appointments: Array<{ id: string; arrivalSource: string | null; saleFolio: string | null }>;
      };
      assert.equal(
        persistedBody.appointments.find((row) => row.id === created.appointment.id)?.arrivalSource,
        "manual",
      );
      assert.equal(
        persistedBody.appointments.find((row) => row.id === linkedBody.appointment.id)?.saleFolio,
        "DMS-QA-123",
      );
      const bogotaAppointment = await request(port, tokens[1]!, "/auth/appointments", {
        method: "POST",
        headers: { "x-correlation-id": refs[1]! },
        body: JSON.stringify({
          dealerId: tenantIds[1],
          title: "Cita dealer Bogota",
          contactId: contactIds[1],
          assignedUserId: userIds[1],
          startsAtLocal: "2026-07-06T09:00",
          endsAtLocal: "2026-07-06T10:00",
          reminderMinutes: null,
        }),
      });
      assert.equal(bogotaAppointment.status, 201);
      const bogotaAppointmentBody = (await bogotaAppointment.json()) as {
        appointment: { startsAt: string; endsAt: string };
      };
      assert.deepEqual(
        [bogotaAppointmentBody.appointment.startsAt, bogotaAppointmentBody.appointment.endsAt],
        ["2026-07-06T14:00:00.000Z", "2026-07-06T15:00:00.000Z"],
      );
      const overlap = await request(port, tokens[0]!, "/auth/appointments", {
        method: "POST",
        headers: { "x-correlation-id": refs[2]! },
        body: JSON.stringify({ ...payload, title: "Cita duplicada" }),
      });
      assert.equal(overlap.status, 409);
      const outside = await request(port, tokens[0]!, "/auth/appointments", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          title: "Fuera de horario",
          startsAtLocal: "2026-12-07T18:15",
          endsAtLocal: "2026-12-07T19:00",
        }),
      });
      assert.equal(outside.status, 400);
      const nonexistent = await request(port, tokens[0]!, "/auth/appointments", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          title: "Hora inexistente",
          startsAtLocal: "2026-03-08T02:30",
          endsAtLocal: "2026-03-08T03:30",
        }),
      });
      assert.equal(nonexistent.status, 400);
      const ambiguous = await request(port, tokens[0]!, "/auth/appointments", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          title: "Hora ambigua",
          startsAtLocal: "2026-11-01T01:30",
          endsAtLocal: "2026-11-01T02:30",
        }),
      });
      assert.equal(ambiguous.status, 400);
      const crossTenant = await request(
        port,
        tokens[1]!,
        `/auth/appointments?dealerId=${tenantIds[0]}&from=2026-12-07T00:00:00.000Z&to=2026-12-08T00:00:00.000Z`,
        { headers: { "x-correlation-id": refs[6]! } },
      );
      assert.equal(crossTenant.status, 403);
      const cancel = await request(
        port,
        tokens[0]!,
        `/auth/appointments/${created.appointment.id}?dealerId=${tenantIds[0]}`,
        {
          method: "PATCH",
          headers: { "x-correlation-id": refs[3]! },
          body: JSON.stringify({ status: "cancelled" }),
        },
      );
      assert.equal(cancel.status, 200);
      const replacement = await request(port, tokens[0]!, "/auth/appointments", {
        method: "POST",
        body: JSON.stringify({ ...payload, title: "Cita tras cancelación" }),
      });
      assert.equal(replacement.status, 201);
      const list = await request(
        port,
        tokens[0]!,
        `/auth/appointments?dealerId=${tenantIds[0]}&from=2026-12-07T00:00:00.000Z&to=2026-12-08T00:00:00.000Z`,
      );
      assert.equal(list.status, 200);
      const listBody = (await list.json()) as { appointments: Array<{ status: string }> };
      assert.deepEqual(listBody.appointments.map((item) => item.status).sort(), [
        "cancelled",
        "scheduled",
        "scheduled",
        "scheduled",
      ]);

      const futureStart = new Date(Date.now() + 15 * 60_000);
      const dueReminder = new Date(Date.now() - 5_000);
      const reminderFixtures = [
        {
          id: randomUUID(),
          tenantId: tenantIds[0]!,
          contactId: contactIds[0]!,
          recipientId: userIds[0]!,
          assignedUserId: userIds[0]!,
          title: "CRM04 aviso asignado",
          status: "scheduled",
          start: futureStart,
          reminder: dueReminder,
          minutes: 15,
        },
        {
          id: randomUUID(),
          tenantId: tenantIds[1]!,
          contactId: contactIds[1]!,
          recipientId: userIds[1]!,
          assignedUserId: null,
          title: "CRM04 aviso creador",
          status: "confirmed",
          start: futureStart,
          reminder: dueReminder,
          minutes: 15,
        },
        {
          id: randomUUID(),
          tenantId: tenantIds[0]!,
          contactId: contactIds[0]!,
          recipientId: userIds[0]!,
          assignedUserId: userIds[0]!,
          title: "CRM04 aviso al iniciar",
          status: "scheduled",
          start: dueReminder,
          reminder: dueReminder,
          minutes: 0,
        },
        {
          id: randomUUID(),
          tenantId: tenantIds[0]!,
          contactId: contactIds[0]!,
          recipientId: userIds[0]!,
          assignedUserId: userIds[0]!,
          title: "CRM04 cita cancelada",
          status: "cancelled",
          start: futureStart,
          reminder: dueReminder,
          minutes: 15,
        },
        {
          id: randomUUID(),
          tenantId: tenantIds[0]!,
          contactId: contactIds[0]!,
          recipientId: userIds[0]!,
          assignedUserId: userIds[0]!,
          title: "CRM04 recordatorio vencido",
          status: "scheduled",
          start: new Date(Date.now() - 10 * 60_000),
          reminder: dueReminder,
          minutes: 15,
        },
        {
          id: randomUUID(),
          tenantId: tenantIds[0]!,
          contactId: contactIds[0]!,
          recipientId: userIds[0]!,
          assignedUserId: userIds[0]!,
          title: "CRM04 sin recordatorio",
          status: "scheduled",
          start: futureStart,
          reminder: null,
          minutes: null,
        },
        {
          id: randomUUID(),
          tenantId: tenantIds[0]!,
          contactId: contactIds[0]!,
          recipientId: userIds[0]!,
          assignedUserId: userIds[0]!,
          title: "CRM04 recordatorio futuro",
          status: "scheduled",
          start: new Date(Date.now() + 45 * 60_000),
          reminder: new Date(Date.now() + 30 * 60_000),
          minutes: 15,
        },
      ];
      for (const reminder of reminderFixtures) {
        await fixture.query(
          "INSERT INTO public.appointments (id,tenant_id,contact_id,assigned_user_id,title,starts_at,ends_at,status,reminder_minutes,reminder_at,created_by_user_id) " +
            "VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6,$7,$8,$9,$10,$11::uuid)",
          [
            reminder.id,
            reminder.tenantId,
            reminder.contactId,
            reminder.assignedUserId,
            reminder.title,
            reminder.start.toISOString(),
            new Date(reminder.start.getTime() + 60 * 60_000).toISOString(),
            reminder.status,
            reminder.minutes,
            reminder.reminder?.toISOString() ?? null,
            reminder.recipientId,
          ],
        );
      }
      const reminderWorkers = [
        new AppointmentReminderWorker(apiPool, 60_000),
        new AppointmentReminderWorker(apiPool, 60_000),
      ];
      try {
        await Promise.all(reminderWorkers.map((worker) => worker.start()));
        await Promise.all(reminderWorkers.map((worker) => worker.runOnce()));
        await Promise.all(reminderWorkers.map((worker) => worker.runOnce()));
      } finally {
        await Promise.all(reminderWorkers.map((worker) => worker.stop()));
      }
      const notificationsByTenant = await Promise.all(
        tenantIds.map((tenantId) =>
          withTenant(
            apiPool,
            tenantId,
            async (client) =>
              (
                await client.query<{
                  title: string;
                  body: string;
                  recipient_user_id: string;
                  automation_reference_id: string;
                }>(
                  "SELECT title,body,recipient_user_id::text AS recipient_user_id,automation_reference_id " +
                    "FROM public.crm_notifications WHERE tenant_id=$1::uuid AND automation_reference_id LIKE 'appointment-reminder:v1:%' " +
                    "ORDER BY automation_reference_id",
                  [tenantId],
                )
              ).rows,
          ),
        ),
      );
      assert.equal(notificationsByTenant[0]!.length, 2);
      assert.equal(notificationsByTenant[0]![0]!.recipient_user_id, userIds[0]);
      assert.ok(
        notificationsByTenant[0]!.some((item) => item.body.includes("CRM04 aviso asignado")),
      );
      assert.ok(
        notificationsByTenant[0]!.some((item) => item.body.includes("CRM04 aviso al iniciar")),
      );
      assert.equal(notificationsByTenant[1]!.length, 1);
      assert.equal(notificationsByTenant[1]![0]!.recipient_user_id, userIds[1]);
      assert.match(notificationsByTenant[1]![0]!.body, /CRM04 aviso creador/);
      const firstDealerNotifications = await request(port, tokens[0]!, "/auth/notifications");
      assert.equal(firstDealerNotifications.status, 200);
      const firstDealerNotificationRows = (await firstDealerNotifications.json()) as {
        notifications: Array<{ dealerId: string; title: string }>;
      };
      assert.deepEqual(
        firstDealerNotificationRows.notifications.map((item) => item.dealerId),
        [tenantIds[0], tenantIds[0]],
      );
      assert.ok(
        firstDealerNotificationRows.notifications.every(
          (item) => item.title === "Recordatorio de cita",
        ),
      );
    } finally {
      if (server) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      await fixture
        .query("DELETE FROM public.admin_audit_events WHERE reference_id = ANY($1::text[])", [refs])
        .catch(() => undefined);
      await fixture
        .query("DELETE FROM public.app_sessions WHERE token_hash = ANY($1::text[])", [hashes])
        .catch(() => undefined);
      await fixture
        .query("DELETE FROM public.tenants WHERE dealer_id = ANY($1::uuid[])", [tenantIds])
        .catch(() => undefined);
      if (userIds.length)
        await fixture
          .query("DELETE FROM public.app_users WHERE id = ANY($1::uuid[])", [userIds])
          .catch(() => undefined);
      fixture.release();
      await apiPool.end();
      await pool.end();
    }
  },
);
