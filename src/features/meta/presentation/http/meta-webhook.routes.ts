import express, { Router } from "express";
import type { MetaWebhookController } from "@/features/meta/presentation/http/meta-webhook.controller";
import { validateSignature } from "./meta-webhook.middleware";
import {
  captureRawBody,
  parseCapturedJsonBody,
} from "@/modules/webhooks/presentation/http/raw-body.middleware";

export function createMetaWebhookRouter(
  controller: MetaWebhookController,
  appSecret?: string,
): Router {
  const router = Router();
  router.get("/", controller.verify);
  router.post(
    "/",
    express.raw({ type: "*/*", limit: "100kb", verify: captureRawBody }),
    validateSignature(appSecret),
    parseCapturedJsonBody,
    controller.receive,
  );
  return router;
}
