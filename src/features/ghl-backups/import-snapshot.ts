import { checksum } from "./backup-contract";

const deliveryDefaults: Record<string, unknown> = {
  provider_account_id: null,
  provider_message_id: null,
  provider_recipient_id: null,
  provider_attachments: [],
  delivery_status: null,
  delivery_at: null,
  delivery_error_code: null,
  delivery_source: null,
};

/** Old snapshots predate APX-G03 columns. Only absent, still-default fields are compatible. */
export function matchesImportSnapshot(kind: string, current: unknown, stored: unknown): boolean {
  if (
    kind !== "messages" ||
    !current ||
    !stored ||
    typeof current !== "object" ||
    typeof stored !== "object"
  )
    return checksum(current) === checksum(stored);
  const projected = { ...current } as Record<string, unknown>;
  for (const [key, defaultValue] of Object.entries(deliveryDefaults)) {
    if (
      !Object.hasOwn(stored, key) &&
      Object.hasOwn(projected, key) &&
      checksum(projected[key]) === checksum(defaultValue)
    )
      delete projected[key];
  }
  return checksum(projected) === checksum(stored);
}
