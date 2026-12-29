import type { Request, Response } from "express";
import type { Pool } from "pg";
import {
  activeSession,
  type IdentityUser,
} from "@/features/identity/presentation/http/routes/route-helpers";
import { isTenantManager } from "@/features/identity/application/tenant-membership.service";

export async function reportingUser(
  pool: Pool,
  request: Request,
  response: Response,
): Promise<IdentityUser | undefined> {
  const user = await activeSession(pool, request);
  if (!user) {
    response.status(401).json({ error: "Inicia sesión para continuar." });
    return;
  }
  return user;
}

export async function canViewDealerReports(
  pool: Pool,
  user: IdentityUser,
  dealerId: string,
): Promise<boolean> {
  return (
    user.account_type === "admin" ||
    (user.account_type === "user" && (await isTenantManager(pool, user.id, dealerId)))
  );
}
