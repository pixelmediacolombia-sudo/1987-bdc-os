import type { Pool } from "pg";
import { safeErrorLabel } from "@/infrastructure/logging/safe-error";
import { withTenant } from "@/features/identity/infrastructure/persistence/postgres/tenant-transaction";

const BATCH_SIZE = 50;

type DueAppointmentReminder = {
  id: string;
  title: string;
  starts_at: Date | string;
  reminder_at: Date | string;
  recipient_user_id: string;
  time_zone: string;
};

export function appointmentReminderReference(
  appointmentId: string,
  reminderAt: Date | string,
): string {
  return "appointment-reminder:v1:" + appointmentId + ":" + new Date(reminderAt).getTime();
}

export class AppointmentReminderWorker {
  private timer: NodeJS.Timeout | undefined;
  private activePoll: Promise<number> | undefined;
  private stopped = true;

  constructor(
    private readonly pool: Pool,
    private readonly pollMs = 15_000,
  ) {}

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    void this.runOnce().catch((error) =>
      console.error("[Appointments] reminder poll failed", safeError(error)),
    );
    this.timer = setInterval(() => {
      void this.runOnce().catch((error) =>
        console.error("[Appointments] reminder poll failed", safeError(error)),
      );
    }, this.pollMs);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.activePoll?.catch(() => 0);
  }

  async runOnce(): Promise<number> {
    if (this.stopped) return 0;
    if (this.activePoll) return this.activePoll;
    this.activePoll = this.dispatchDueReminders();
    try {
      return await this.activePoll;
    } finally {
      this.activePoll = undefined;
    }
  }

  private async dispatchDueReminders(): Promise<number> {
    const tenants = await this.pool.query<{ tenant_id: string }>(
      "SELECT tenant_id::text AS tenant_id FROM public.list_appointment_reminder_tenant_ids() AS tenants(tenant_id)",
    );
    let dispatched = 0;

    for (const { tenant_id: tenantId } of tenants.rows) {
      if (this.stopped) return dispatched;
      const reminders = await withTenant(
        this.pool,
        tenantId,
        async (client) =>
          (
            await client.query<DueAppointmentReminder>(
              [
                "SELECT a.id::text AS id,a.title,a.starts_at,a.reminder_at,",
                "       recipient.user_id::text AS recipient_user_id,t.timezone AS time_zone",
                "  FROM public.appointments a",
                "  JOIN public.tenants t ON t.dealer_id=a.tenant_id",
                "  JOIN LATERAL (",
                "    SELECT m.user_id FROM public.user_tenant_memberships m",
                "    JOIN public.app_users u ON u.id=m.user_id AND u.status='active'",
                "     WHERE m.tenant_id=a.tenant_id AND m.user_id IN (a.assigned_user_id,a.created_by_user_id)",
                "     ORDER BY CASE WHEN m.user_id=a.assigned_user_id THEN 0 ELSE 1 END LIMIT 1",
                "  ) recipient ON true",
                " WHERE a.tenant_id=$1::uuid AND a.reminder_minutes IS NOT NULL AND a.reminder_at IS NOT NULL",
                "   AND a.reminder_at<=now() AND a.starts_at>now()-interval '30 seconds' AND a.status IN ('scheduled','confirmed')",
                "   AND NOT EXISTS (",
                "     SELECT 1 FROM public.crm_notifications n",
                "      WHERE n.tenant_id=a.tenant_id",
                "        AND n.automation_reference_id='appointment-reminder:v1:' || a.id::text || ':' ||",
                "            floor(extract(epoch FROM a.reminder_at)*1000)::bigint::text",
                "   )",
                " ORDER BY a.reminder_at,a.id LIMIT $2::integer",
              ].join("\n"),
              [tenantId, BATCH_SIZE],
            )
          ).rows,
      );

      for (const reminder of reminders) {
        if (this.stopped) return dispatched;
        const localizedStart = new Intl.DateTimeFormat("es", {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: reminder.time_zone,
        }).format(new Date(reminder.starts_at));
        const inserted = await withTenant(
          this.pool,
          tenantId,
          async (client) =>
            (
              await client.query(
                [
                  "INSERT INTO public.crm_notifications (tenant_id,recipient_user_id,title,body,automation_reference_id)",
                  "VALUES ($1::uuid,$2::uuid,$3,$4,$5)",
                  "ON CONFLICT (tenant_id,automation_reference_id) DO NOTHING",
                  "RETURNING id",
                ].join("\n"),
                [
                  tenantId,
                  reminder.recipient_user_id,
                  "Recordatorio de cita",
                  "La cita “" + reminder.title + "” está programada para " + localizedStart + ".",
                  appointmentReminderReference(reminder.id, reminder.reminder_at),
                ],
              )
            ).rowCount ?? 0,
        );
        dispatched += inserted;
      }
    }
    return dispatched;
  }
}

function safeError(error: unknown): string {
  return safeErrorLabel(error);
}
