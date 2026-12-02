export function quotePostgresIdentifier(value: string): string {
  const identifier = value.trim();
  if (!identifier || identifier.includes("\0")) {
    throw new Error("PostgreSQL role name must be a non-empty identifier");
  }
  return `"${identifier.replace(/"/g, '""')}"`;
}
