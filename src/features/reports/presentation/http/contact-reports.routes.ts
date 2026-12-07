import express from "express";
import type { Pool } from "pg";
import { ContactReportsController } from "./contact-reports.controller";

export function createContactReportsRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new ContactReportsController(pool);
  router.get("/reports/contacts", controller.getContacts.bind(controller));
  return router;
}
