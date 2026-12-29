import type {
  ConversationAttachment,
  ConversationAttachmentReader,
} from "@/features/contacts/application/conversation-attachment-reader.port";
import { ConversationMediaRepository } from "@/modules/media/infrastructure/persistence/conversation-media.repository";
import { detectMediaFile } from "@/modules/media/domain/conversation-media";

export class ArchivedConversationAttachmentReader implements ConversationAttachmentReader {
  constructor(
    private readonly repository: ConversationMediaRepository,
    private readonly source: ConversationAttachmentReader,
  ) {}

  async read(
    tenantId: string,
    accountId: string,
    attachment: ConversationAttachment,
    context?: { messageId: string; index: number },
  ) {
    if (!context) throw new Error("Archive message context required");
    const stored = await this.repository.getAttached(tenantId, context.messageId, context.index);
    if (stored) return stored.data as Buffer;
    const bytes = await this.source.read(tenantId, accountId, attachment);
    const file = detectMediaFile(bytes, attachment.filename);
    await this.repository.saveReceived(
      tenantId,
      context.messageId,
      context.index,
      attachment,
      file,
    );
    return bytes;
  }
}

export class ConversationMediaArchiveWorker {
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;

  constructor(
    private readonly repository: ConversationMediaRepository,
    private readonly reader: ConversationAttachmentReader,
  ) {}

  async tick(): Promise<void> {
    for (let index = 0; index < 3; index++) {
      const job = await this.repository.claim();
      if (!job) break;
      try {
        await this.reader.read(job.tenantId, job.provider_account_id, job.attachment, {
          messageId: job.message_id,
          index: job.attachment_index,
        });
      } catch {
        await this.repository.fail(job);
      }
    }
  }

  start() {
    const run = () => {
      if (!this.running)
        this.running = this.tick()
          .catch(() => undefined)
          .finally(() => {
            this.running = undefined;
          });
    };
    run();
    this.timer = setInterval(run, 5000);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }
}
