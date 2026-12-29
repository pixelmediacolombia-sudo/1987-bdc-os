import express from "express";
import type { ConversationAttachmentReader } from "@/features/contacts/application/conversation-attachment-reader.port";
import { ConversationAttachmentController } from "./controllers/conversation-attachment.controller";
import type { Pool } from "pg";
import { ContactDetailController } from "./controllers/contact-detail.controller";

export function createContactDetailRouter(
  pool: Pool,
  attachmentReader?: ConversationAttachmentReader,
): express.Router {
  const router = express.Router();
  const controller = new ContactDetailController(pool);
  router.get(
    "/contacts/:contactId/messages/:messageId/attachments/:index",
    new ConversationAttachmentController(pool, attachmentReader).download,
  );
  router.patch("/contacts/:contactId", controller.updateContactsByContactId.bind(controller));

  router.get("/contacts/:contactId", controller.getContactsByContactId.bind(controller));

  return router;
}
