import type { MediaFile } from "@/modules/media/domain/conversation-media";

export type MetaMessagingChannel = "messenger" | "instagram" | "whatsapp";

export type MetaGraphMessageInput = {
  channel: MetaMessagingChannel;
  senderId: string;
  recipientId: string;
  accessToken: string;
  text: string;
};

export type MetaGraphMessageResult = { messageId: string };

export class MetaGraphApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly deliveryAttempted = true,
  ) {
    super(message);
    this.name = "MetaGraphApiError";
  }
}

export class MetaGraphApiClient {
  constructor(
    private readonly baseUrl = "https://graph.facebook.com",
    private readonly apiVersion = "v27.0",
    private readonly request: typeof fetch = fetch,
  ) {}

  async sendMedia(
    input: Omit<MetaGraphMessageInput, "text"> & { uploadSenderId?: string; file: MediaFile },
  ): Promise<MetaGraphMessageResult> {
    if (!input.senderId || !input.uploadSenderId || !input.recipientId || !input.accessToken)
      throw new MetaGraphApiError("Media delivery fields missing", 400, false);
    const upload = new FormData();
    const extension =
      input.file.mimeType === "image/png"
        ? "png"
        : input.file.mimeType === "image/jpeg"
          ? "jpg"
          : input.file.mimeType.split("/")[1]!;
    const file = new Blob([new Uint8Array(input.file.bytes)], { type: input.file.mimeType });
    if (input.channel === "whatsapp") {
      upload.set("messaging_product", "whatsapp");
      upload.set("type", input.file.mimeType);
      upload.set("file", file, `attachment.${extension}`);
    } else {
      upload.set(
        "message",
        JSON.stringify({ attachment: { type: input.file.kind, payload: { is_reusable: true } } }),
      );
      upload.set("filedata", file, `attachment.${extension}`);
      if (input.channel === "instagram") upload.set("platform", "instagram");
    }
    const path = input.channel === "whatsapp" ? "media" : "message_attachments";
    const metadata = await this.mediaRequest(
      new URL(
        `/${this.apiVersion}/${encodeURIComponent(input.uploadSenderId)}/${path}`,
        this.baseUrl,
      ),
      { method: "POST", body: upload },
      input.accessToken,
      false,
    );
    const id = input.channel === "whatsapp" ? metadata.id : metadata.attachment_id;
    if (typeof id !== "string" || !id)
      throw new MetaGraphApiError("Meta upload did not return an attachment ID", 502, false);
    const body =
      input.channel === "whatsapp"
        ? {
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: input.recipientId,
            type: input.file.kind,
            [input.file.kind]: { id },
          }
        : {
            recipient: { id: input.recipientId },
            messaging_type: "RESPONSE",
            message: { attachment: { type: input.file.kind, payload: { attachment_id: id } } },
          };
    const result = await this.mediaRequest(
      new URL(`/${this.apiVersion}/${encodeURIComponent(input.senderId)}/messages`, this.baseUrl),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      input.accessToken,
      true,
    );
    const messageId =
      result.message_id ?? (result.messages as Array<{ id?: unknown }> | undefined)?.[0]?.id;
    if (typeof messageId !== "string" || !messageId)
      throw new MetaGraphApiError("Meta send did not return a message ID", 502);
    return { messageId };
  }

  private async mediaRequest(
    url: URL,
    options: RequestInit,
    token: string,
    deliveryAttempted: boolean,
  ): Promise<Record<string, unknown>> {
    let response: Response;
    try {
      response = await this.request(url, {
        ...options,
        headers: { ...options.headers, authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20000),
        redirect: "error",
      });
    } catch {
      throw new MetaGraphApiError(
        "Meta media request response unavailable",
        undefined,
        deliveryAttempted,
      );
    }
    const payload = (await response.json().catch(() => undefined)) as
      Record<string, unknown> | undefined;
    if (!response.ok)
      throw new MetaGraphApiError(
        `Meta media request rejected (HTTP ${response.status})`,
        response.status,
        deliveryAttempted,
      );
    if (!payload)
      throw new MetaGraphApiError("Meta media response invalid", 502, deliveryAttempted);
    return payload;
  }

  async sendText(input: MetaGraphMessageInput): Promise<MetaGraphMessageResult> {
    if (
      !input.senderId.trim() ||
      !input.recipientId.trim() ||
      !input.accessToken.trim() ||
      !input.text.trim()
    ) {
      throw new MetaGraphApiError("Meta message is missing required delivery fields", 400);
    }

    const url = new URL(
      `/${this.apiVersion}/${encodeURIComponent(input.senderId)}/messages`,
      this.baseUrl,
    );
    const body =
      input.channel === "whatsapp"
        ? {
            messaging_product: "whatsapp",
            recipient_type: "individual",
            to: input.recipientId,
            type: "text",
            text: { body: input.text },
          }
        : {
            recipient: { id: input.recipientId },
            messaging_type: "RESPONSE",
            message: { text: input.text },
          };

    let response: Response;
    try {
      response = await this.request(url, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          authorization: `Bearer ${input.accessToken}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new MetaGraphApiError("Meta Graph API request failed before a response was received");
    }

    const payload: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const error =
        payload && typeof payload === "object"
          ? (payload as { error?: { message?: unknown } }).error
          : undefined;
      const detail = typeof error?.message === "string" ? error.message : `HTTP ${response.status}`;
      throw new MetaGraphApiError(
        `Meta Graph API rejected message: ${detail.replaceAll(input.accessToken, "[REDACTED]")}`,
        response.status,
      );
    }

    const messageId =
      payload && typeof payload === "object"
        ? ((payload as { message_id?: unknown; messages?: Array<{ id?: unknown }> }).message_id ??
          (payload as { messages?: Array<{ id?: unknown }> }).messages?.[0]?.id)
        : undefined;
    if (typeof messageId !== "string" || !messageId.trim()) {
      throw new MetaGraphApiError("Meta Graph API response did not include a message id", 502);
    }
    return { messageId };
  }
}
