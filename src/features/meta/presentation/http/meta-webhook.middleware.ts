import type { RequestHandler } from "express";
import { isValidMetaWebhookSignature } from "@/features/meta/domain/meta-webhook.signature";
import type { RawBodyRequest } from "@/modules/webhooks/presentation/http/raw-body.middleware";

export function validateSignature(appSecret?: string): RequestHandler {
  return (request, response, next) => {
    const rawBody = (request as RawBodyRequest).rawBody;
    const signature = request.get("x-hub-signature-256") ?? "";
    if (!appSecret || !rawBody || !isValidMetaWebhookSignature(rawBody, signature, appSecret)) {
      response.status(appSecret ? 401 : 503).json({
        error: appSecret
          ? "Invalid Meta webhook signature"
          : "Meta webhook secret is not configured",
      });
      return;
    }
    next();
  };
}
