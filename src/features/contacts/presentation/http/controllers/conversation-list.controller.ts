import express, { type Request, type Response } from "express";
import type { Pool } from "pg";
import {
  UUID,
  type InboxConversationRow,
  dealerUser,
  withTenant,
  isMember,
} from "../contacts.route-helpers";
import { isTenantAdvisor } from "@/features/identity/application/tenant-membership.service";

export class ConversationListController {
  constructor(private readonly pool: Pool) {}

  async getConversations(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId)) {
        response.status(400).json({ error: "Selecciona un dealer válido." });
        return;
      }
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const advisorId = (await isTenantAdvisor(this.pool, user.id, dealerId)) ? user.id : null;
      const search =
        typeof request.query.search === "string" ? request.query.search.trim().slice(0, 120) : "";
      const channel =
        typeof request.query.channel === "string" ? request.query.channel.trim().toLowerCase() : "";
      const unreadOnly = request.query.unreadOnly === "true";
      const conversationId =
        typeof request.query.conversationId === "string" ? request.query.conversationId : "";
      if (conversationId && !UUID.test(conversationId)) {
        response.status(400).json({ error: "Selecciona una conversación válida." });
        return;
      }
      if (channel && !["messenger", "instagram", "whatsapp", "facebook"].includes(channel)) {
        response.status(400).json({ error: "El canal seleccionado no es válido." });
        return;
      }
      const rawLimit = Number(request.query.limit ?? 50),
        rawOffset = Number(request.query.offset ?? 0);
      const limit = Number.isInteger(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 50;
      const offset = Number.isInteger(rawOffset) ? Math.max(rawOffset, 0) : 0;
      const result = await withTenant(this.pool, dealerId, async (client) => {
        if (conversationId) {
          const focused = await client.query<InboxConversationRow>(
            `
            SELECT cv.id::text AS id, cv.tenant_id::text AS "dealerId", cv.contact_id::text AS "contactId",
              c.display_name AS "contactName", c.phone, cv.channel, cv.owner, cv.state,
              cv.last_activity AS "lastActivity", lm.content AS "lastMessage", lm.direction AS "lastDirection",
              cv.assigned_user_id::text AS "assignedUserId", assignee.display_name AS "assignedUserName",
              (cv.read_at IS NOT NULL) AS "isRead"
            FROM public.conversations cv
            JOIN public.contacts c ON c.tenant_id=cv.tenant_id AND c.id=cv.contact_id
            LEFT JOIN public.app_users assignee ON assignee.id=cv.assigned_user_id AND assignee.status='active'
            LEFT JOIN LATERAL (SELECT m.content,m.direction FROM public.messages m
              WHERE m.tenant_id=cv.tenant_id AND m.conversation_id=cv.id
              ORDER BY m.created_at DESC,m.id DESC LIMIT 1) lm ON true
            WHERE cv.tenant_id=$1::uuid AND cv.id=$2::uuid
              AND ($3::uuid IS NULL OR cv.assigned_user_id=$3::uuid) LIMIT 1`,
            [dealerId, conversationId, advisorId],
          );
          return { conversations: focused.rows, total: focused.rowCount ?? 0, limit: 1, offset: 0 };
        }
        const filter = `cv.tenant_id = $1::uuid AND ($7::uuid IS NULL OR cv.assigned_user_id=$7::uuid)
          AND ($2 = '' OR c.display_name ILIKE '%' || $2 || '%' OR c.phone ILIKE '%' || $2 || '%'
            OR c.email ILIKE '%' || $2 || '%' OR lm.content ILIKE '%' || $2 || '%')
          AND (NOT $4::boolean OR cv.read_at IS NULL)
          AND ($3 = '' OR ($3 = 'facebook' AND lower(cv.channel) IN ('facebook', 'fb', 'messenger'))
            OR ($3 = 'messenger' AND lower(cv.channel) IN ('messenger', 'facebook', 'fb'))
            OR ($3 = 'instagram' AND lower(cv.channel) IN ('instagram', 'ig')) OR lower(cv.channel) = $3)`;
        const count = search
          ? await client.query<{ total: number }>(
              `SELECT COUNT(*)::int AS total
                 FROM public.conversations AS cv
                 JOIN public.contacts AS c ON c.tenant_id = cv.tenant_id AND c.id = cv.contact_id
                 LEFT JOIN LATERAL (SELECT m.content FROM public.messages AS m
                   WHERE m.tenant_id = cv.tenant_id AND m.conversation_id = cv.id
                   ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS lm ON true
                WHERE ${filter.replaceAll("$7", "$5")}`,
              [dealerId, search, channel, unreadOnly, advisorId],
            )
          : await client.query<{ total: number }>(
              `SELECT COUNT(*)::int AS total FROM public.conversations AS cv
                WHERE cv.tenant_id=$1::uuid
                  AND EXISTS (SELECT 1 FROM public.contacts AS c
                    WHERE c.id = cv.contact_id AND c.tenant_id = cv.tenant_id)
                  AND ($2::boolean = false OR cv.read_at IS NULL)
                  AND ($3::text[] IS NULL OR lower(cv.channel) = ANY($3::text[]))
                  AND ($4::uuid IS NULL OR cv.assigned_user_id=$4::uuid)`,
              [
                dealerId,
                unreadOnly,
                channel
                  ? channel === "facebook" || channel === "messenger"
                    ? ["facebook", "fb", "messenger"]
                    : channel === "instagram"
                      ? ["instagram", "ig"]
                      : ["whatsapp"]
                  : null,
                advisorId,
              ],
            );
        const rowProjection = `SELECT cv.id::text AS id, cv.tenant_id::text AS "dealerId", cv.contact_id::text AS "contactId",
                  c.display_name AS "contactName", c.phone, cv.channel, cv.owner, cv.state,
                  cv.last_activity AS "lastActivity", lm.content AS "lastMessage", lm.direction AS "lastDirection",
                  cv.assigned_user_id::text AS "assignedUserId", assignee.display_name AS "assignedUserName",
                  (cv.read_at IS NOT NULL) AS "isRead"`;
        const detailJoins = `JOIN public.contacts AS c ON c.tenant_id = cv.tenant_id AND c.id = cv.contact_id
             LEFT JOIN public.app_users AS assignee ON assignee.id = cv.assigned_user_id AND assignee.status = 'active'
             LEFT JOIN LATERAL (SELECT m.content, m.direction FROM public.messages AS m
               WHERE m.tenant_id = cv.tenant_id AND m.conversation_id = cv.id
               ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS lm ON true`;
        const rowOrder = "ORDER BY cv.last_activity DESC NULLS LAST, cv.id DESC";
        // In the unfiltered inbox, select the page before loading each last
        // message. Search and channel filters keep the original query so they
        // continue to match contact and message content before pagination.
        const defaultPage = !search && !channel && !unreadOnly;
        const rowSql = defaultPage
          ? `WITH page AS MATERIALIZED (
               SELECT cv.id, cv.tenant_id, cv.contact_id, cv.channel, cv.owner, cv.state,
                      cv.last_activity, cv.assigned_user_id, cv.read_at
                 FROM public.conversations AS cv WHERE cv.tenant_id = $1::uuid
                   AND ($4::uuid IS NULL OR cv.assigned_user_id=$4::uuid)
                ORDER BY cv.last_activity DESC NULLS LAST, cv.id DESC LIMIT $2 OFFSET $3
             ) ${rowProjection} FROM page AS cv ${detailJoins} ${rowOrder}`
          : `${rowProjection} FROM public.conversations AS cv ${detailJoins}
             WHERE ${filter} ${rowOrder} LIMIT $5 OFFSET $6`;
        const rows = await client.query<InboxConversationRow>(
          rowSql,
          defaultPage
            ? [dealerId, limit, offset, advisorId]
            : [dealerId, search, channel, unreadOnly, limit, offset, advisorId],
        );
        return { conversations: rows.rows, total: count.rows[0]?.total ?? 0, limit, offset };
      });
      response.status(200).json(result);
    } catch {
      response.status(500).json({ error: "No pudimos cargar las conversaciones." });
    }
  }

  async getConversationsAssignees(request: Request, response: Response): Promise<void> {
    try {
      const user = await dealerUser(this.pool, request, response);
      if (!user) return;
      const dealerId = typeof request.query.dealerId === "string" ? request.query.dealerId : "";
      if (!UUID.test(dealerId)) {
        response.status(400).json({ error: "El dealer no es válido." });
        return;
      }
      if (!(await isMember(this.pool, user.id, dealerId))) {
        response.status(403).json({ error: "No tienes acceso a este dealer." });
        return;
      }
      const assignees = await withTenant(this.pool, dealerId, async (client) => {
        const result = await client.query(
          `SELECT u.id::text AS id, u.display_name AS "displayName"
             FROM public.user_tenant_memberships AS m
             JOIN public.app_users AS u ON u.id = m.user_id
            WHERE m.tenant_id = $1::uuid AND m.role = 'advisor' AND u.account_type = 'user' AND u.status = 'active'
            ORDER BY lower(u.display_name), lower(u.email)`,
          [dealerId],
        );
        return result.rows;
      });
      response.status(200).json({ assignees });
    } catch {
      response.status(500).json({ error: "No pudimos cargar los asesores del dealer." });
    }
  }
}
