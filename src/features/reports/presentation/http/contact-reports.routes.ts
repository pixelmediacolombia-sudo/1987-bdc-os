import express from "express";
import type { Pool } from "pg";
import { ContactReportsController } from "./contact-reports.controller";
import { CohortReportsController } from "./cohort-reports.controller";

import { MetaSignalsController } from "./meta-signals.controller";

export function createContactReportsRouter(pool: Pool): express.Router {
  const router = express.Router();
  const controller = new ContactReportsController(pool);
  router.get("/reports/contacts", controller.getContacts.bind(controller));
  const cohort = new CohortReportsController(pool);
  router.get("/reports/cohorts", cohort.get.bind(cohort));
  const meta = new MetaSignalsController(pool);
  router.get("/reports/meta-signals", meta.get.bind(meta));
  return router;
}
