import express from "express";
import type { ApexFrontendController } from "./apex-frontend.controller";

export function createApexFrontendRouter(controller: ApexFrontendController): express.Router {
  const router = express.Router();
  router.use(controller.serve.bind(controller));
  return router;
}
