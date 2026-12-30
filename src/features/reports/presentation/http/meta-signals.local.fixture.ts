import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";

export const META_QA_EMAILS = ["qa.meta.gestor@hgs.test", "qa.meta.asesor@hgs.test"];

export function localMetaPool(): Pool {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (
    process.env.NODE_ENV === "production" ||
    !["postgres", "localhost", "127.0.0.1"].includes(url.hostname) ||
    url.pathname !== "/bdc_os_local"
  ) {
    throw new Error("Meta fixtures require the local HGS database");
  }
  return new Pool({ connectionString: url.toString() });
}

export async function createMetaFixture(pool: Pool) {
  let dealers: string[] = [];
  const identities = (
    await pool.query<{ id: string; email: string }>(
      "SELECT id::text,email FROM public.app_users WHERE lower(email)=ANY($1::text[]) AND account_type='user' AND status='active'",
      [META_QA_EMAILS],
    )
  ).rows;
  const users = META_QA_EMAILS.map(
    (email) => identities.find((user) => user.email.toLowerCase() === email)?.id,
  );
  if (users.some((id) => !id))
    throw new Error(
      "Restore the permanent local Meta QA accounts before running tests; do not replace their identities.",
    );
  const qaUsers = users as string[];
  const memberships = (
    await pool.query<{ user_id: string; tenant_id: string }>(
      "SELECT user_id::text,tenant_id::text FROM public.user_tenant_memberships WHERE user_id=ANY($1::uuid[])",
      [qaUsers],
    )
  ).rows;
  const ownedDealer = memberships.find((row) => row.user_id === qaUsers[0])?.tenant_id;
  if (
    !ownedDealer ||
    memberships.length !== 2 ||
    memberships.some((row) => row.tenant_id !== ownedDealer)
  ) {
    throw new Error("The permanent QA identities must belong to their single shared demo dealer.");
  }
  dealers = [ownedDealer, randomUUID()];
  const suffix = randomUUID().slice(0, 8);
  const opportunityTitles = [
    "QA-018 · unidad de interés",
    "QA · señal fallida",
    "QA · señal con acuse",
    "QA · caso ajeno",
  ].map((title) => title + " · prueba " + suffix);
  const tokens = [randomBytes(32).toString("base64url"), randomBytes(32).toString("base64url")];
  const fixture = {
    dealers,
    users: qaUsers,
    tokens,
    opportunityTitles,
    contacts: [randomUUID(), randomUUID()],
    conversations: [randomUUID(), randomUUID()],
    messages: [randomUUID(), randomUUID()],
    opportunities: [randomUUID(), randomUUID(), randomUUID(), randomUUID()],
    signals: [randomUUID(), randomUUID(), randomUUID(), randomUUID()],
    appointments: [randomUUID(), randomUUID()],
  };
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.history_import','true',true)");
    for (const dealer of dealers.slice(1))
      await client.query(
        "INSERT INTO public.tenants (dealer_id,dealer_name,timezone,policy_version,status) VALUES ($1,'APX07 Meta QA','America/Bogota','shared_dealer_v1','active')",
        [dealer],
      );
    for (const [index, user] of qaUsers.entries()) {
      await client.query(
        "INSERT INTO public.app_sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 hour')",
        [user, createHash("sha256").update(tokens[index]!).digest("hex")],
      );
      // Reuse the permanent single-dealer membership; tests never add another.
    }
    for (const [index, dealer] of dealers.entries()) {
      const contact = fixture.contacts[index],
        conversation = fixture.conversations[index],
        message = fixture.messages[index];
      await client.query(
        "INSERT INTO public.contacts (id,tenant_id,provider_contact_id,display_name,preferred_language,consent_state) VALUES ($1,$2,$3,$4,'es','unknown')",
        [
          contact,
          dealer,
          `manual:meta-test:${contact}`,
          index === 0 ? "QA-018 · comprador sintético" : "Otro dealer QA",
        ],
      );
      await client.query(
        "INSERT INTO public.conversations (id,tenant_id,contact_id,provider_conversation_id,channel,assigned_user_id) VALUES ($1,$2,$3,$4,'whatsapp',$5)",
        [
          conversation,
          dealer,
          contact,
          `meta-apx07:${conversation}`,
          index === 0 ? users[1] : null,
        ],
      );
      for (const id of [message, randomUUID()])
        await client.query(
          "INSERT INTO public.messages (id,tenant_id,conversation_id,external_id,direction,sender_type,content,status) VALUES ($1,$2,$3,$4,'inbound','client','QA-018 seguimiento sintético','received')",
          [id, dealer, conversation, `meta-apx07:${id}`],
        );
      await client.query(
        "INSERT INTO public.marketing_touchpoints (tenant_id,contact_id,conversation_id,message_id,provider_message_id,channel,campaign_id,ad_id) VALUES ($1,$2,$3,$4,$5,'whatsapp','Campaña QA',$6)",
        [
          dealer,
          contact,
          conversation,
          message,
          `meta-apx07:${message}`,
          index === 0 ? "Anuncio B QA" : "Anuncio otro dealer QA",
        ],
      );
    }
    await client.query(
      "INSERT INTO public.commercial_signal_routes (tenant_id,channel,selected_emitter,version) VALUES ($1,'whatsapp','ghl',2) ON CONFLICT (tenant_id,channel,event_name) DO NOTHING",
      [dealers[0]],
    );
    for (let index = 0; index < 4; index++) {
      const tenant = index === 3 ? 1 : 0;
      await client.query(
        "INSERT INTO public.opportunities (id,tenant_id,contact_id,title,contact_name,stage,assigned_user_id) VALUES ($1,$2,$3,$4,'Comprador QA','working',$5)",
        [
          fixture.opportunities[index],
          dealers[tenant],
          fixture.contacts[tenant],
          opportunityTitles[index],
          index === 0 ? users[1] : tenant === 0 ? users[0] : null,
        ],
      );
      await client.query(
        `INSERT INTO public.commercial_signal_ledger (id,tenant_id,opportunity_id,contact_id,source_message_id,touchpoint_id,
        status,reason_code,rule_version,channel,emitter,route_version,provider_ack_id,delivered_at,delivery_error,compared_at)
        SELECT $1,$2,$3,$4,$5,tp.id,$6,'local_qa_fixture','commercial_signal_v1','whatsapp','hgs_direct',1,$7,
          CASE WHEN $7::text IS NOT NULL THEN now() ELSE NULL END,$8,now()-($9::int*interval '1 minute')
        FROM public.marketing_touchpoints tp WHERE tp.tenant_id=$2 AND tp.message_id=$5`,
        [
          fixture.signals[index],
          dealers[tenant],
          fixture.opportunities[index],
          fixture.contacts[tenant],
          fixture.messages[tenant],
          ["compared", "failed", "sent", "pending"][index],
          index === 2 ? "QA-ACK-SINTETICO" : null,
          index === 1 ? "meta_http_503" : null,
          index,
        ],
      );
    }
    for (const [index, appointment] of fixture.appointments.entries()) {
      await client.query(
        "INSERT INTO public.appointments (id,tenant_id,contact_id,opportunity_id,assigned_user_id,title,starts_at,ends_at,status,vehicle_vin) VALUES ($1,$2,$3,$4,$5,$6,now()+interval '1 day',now()+interval '25 hours','completed','1HGCM82633A004352')",
        [
          appointment,
          dealers[0],
          fixture.contacts[0],
          fixture.opportunities[0],
          users[index === 0 ? 1 : 0],
          index === 0 ? "QA-018 · visita con VIN" : "Cita privada de gestor QA",
        ],
      );
    }
    await client.query(
      "INSERT INTO public.appointment_evidence (appointment_id,tenant_id,arrival_at,arrival_source,sale_at,sale_source,sale_folio) VALUES ($1,$2,now(),'manual',now(),'manual',$3)",
      [fixture.appointments[0], dealers[0], `QA-DMS-MANUAL-${fixture.appointments[0]}`],
    );
    await client.query("COMMIT");
    return fixture;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function removeMetaFixture(
  pool: Pool,
  fixture: {
    dealers: string[];
    users: string[];
    tokens: string[];
    contacts: string[];
    opportunities: string[];
    appointments: string[];
  },
): Promise<void> {
  if (
    !Array.isArray(fixture.tokens) ||
    !fixture.tokens.length ||
    !Array.isArray(fixture.contacts) ||
    fixture.dealers.length !== 2
  )
    throw new Error("Cleanup requires exact test IDs and session tokens.");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const protectedTenant = await client.query(
      "SELECT 1 FROM public.tenants WHERE dealer_id=$1 AND dealer_name<>'APX07 Meta QA'",
      [fixture.dealers[1]],
    );
    if (protectedTenant.rowCount) throw new Error("Refusing to remove a permanent dealer.");
    // Test records live in the QA account's own dealer. Prefix + exact IDs protect the manual demo.
    await client.query(
      "DELETE FROM public.appointments a USING public.contacts c WHERE a.contact_id=c.id AND a.tenant_id=c.tenant_id AND a.tenant_id=$1 AND a.id=ANY($2::uuid[]) AND c.id=ANY($3::uuid[]) AND c.provider_contact_id LIKE 'manual:meta-test:%'",
      [fixture.dealers[0], fixture.appointments, fixture.contacts],
    );
    await client.query(
      "DELETE FROM public.opportunities o USING public.contacts c WHERE o.contact_id=c.id AND o.tenant_id=c.tenant_id AND o.tenant_id=$1 AND o.id=ANY($2::uuid[]) AND c.id=ANY($3::uuid[]) AND c.provider_contact_id LIKE 'manual:meta-test:%'",
      [fixture.dealers[0], fixture.opportunities, fixture.contacts],
    );
    await client.query(
      "DELETE FROM public.contacts WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND provider_contact_id LIKE 'manual:meta-test:%'",
      [fixture.dealers[0], fixture.contacts],
    );
    await client.query(
      "DELETE FROM public.tenants WHERE dealer_id=$1 AND dealer_name='APX07 Meta QA'",
      [fixture.dealers[1]],
    );
    const hashes = fixture.tokens.map((token) => createHash("sha256").update(token).digest("hex"));
    await client.query(
      "DELETE FROM public.app_sessions WHERE user_id=ANY($1::uuid[]) AND token_hash=ANY($2::text[])",
      [fixture.users, hashes],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
