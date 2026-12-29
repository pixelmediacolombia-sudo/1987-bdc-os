import { createHash } from "node:crypto";

export type MetaCapiPayload = {
  data: Array<{
    event_name: string;
    event_time: number;
    action_source: "business_messaging";
    event_id: string;
    messaging_channel: "whatsapp";
    user_data: Record<string, string>;
    custom_data: {
      dealer: string;
      objectives_answered?: number;
      lead_source: "whatsapp_ctwa";
    };
  }>;
};

export function hasMetaCapiAttribution(ctwaClid?: string | null): boolean {
  return Boolean(ctwaClid?.trim());
}

export function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function hashEmail(email?: string): string | undefined {
  const normalized = email?.trim().toLowerCase();
  return normalized ? sha256(normalized) : undefined;
}

export function hashPhone(phone?: string): string | undefined {
  const digits = phone?.replace(/\D/g, "") ?? "";
  if (!digits) return undefined;
  const e164WithoutPlus = digits.length === 10 ? `1${digits}` : digits;
  return sha256(e164WithoutPlus);
}

export function buildMetaCapiPayload(input: {
  eventName: string;
  eventId: string;
  eventTime: Date;
  dealer: string;
  contactId: string;
  phone?: string;
  email?: string;
  ctwaClid?: string;
  objectivesAnswered: number;
}): MetaCapiPayload {
  const userData: Record<string, string> = {
    external_id: sha256(input.contactId),
  };
  const phoneHash = hashPhone(input.phone);
  const emailHash = hashEmail(input.email);
  if (phoneHash) userData.ph = phoneHash;
  if (emailHash) userData.em = emailHash;
  if (input.ctwaClid?.trim()) userData.ctwa_clid = input.ctwaClid.trim();

  return {
    data: [
      {
        event_name: input.eventName,
        event_time: Math.floor(input.eventTime.getTime() / 1000),
        action_source: "business_messaging",
        event_id: input.eventId,
        messaging_channel: "whatsapp",
        user_data: userData,
        custom_data: {
          dealer: input.dealer,
          objectives_answered: input.objectivesAnswered,
          lead_source: "whatsapp_ctwa",
        },
      },
    ],
  };
}

export function buildCommercialLeadPayload(input: {
  eventId: string;
  eventTime: Date;
  dealer: string;
  contactId: string;
  phone?: string;
  email?: string;
  ctwaClid: string;
}): MetaCapiPayload {
  if (!input.ctwaClid.trim()) throw new Error("Commercial lead requires verified CTWA click ID");
  const userData: Record<string, string> = {
    external_id: sha256(input.contactId),
    ctwa_clid: input.ctwaClid.trim(),
  };
  const phoneHash = hashPhone(input.phone);
  const emailHash = hashEmail(input.email);
  if (phoneHash) userData.ph = phoneHash;
  if (emailHash) userData.em = emailHash;
  return {
    data: [
      {
        event_name: "LeadSubmitted",
        event_time: Math.floor(input.eventTime.getTime() / 1000),
        action_source: "business_messaging",
        event_id: input.eventId,
        messaging_channel: "whatsapp",
        user_data: userData,
        custom_data: { dealer: input.dealer, lead_source: "whatsapp_ctwa" },
      },
    ],
  };
}

export function retryDelayMs(attempt: number): number {
  return (
    [60_000, 300_000, 900_000, 3_600_000, 21_600_000][Math.max(0, Math.min(attempt - 1, 4))] ??
    21_600_000
  );
}
