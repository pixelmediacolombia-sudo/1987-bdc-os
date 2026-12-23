import axios from "axios";
import type { MetaCapiPayload } from "@/modules/decisions/domain/meta-capi";

export class QualificationDeliveryError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "QualificationDeliveryError";
  }

  get retryable(): boolean {
    return this.status === 429 || (this.status !== undefined && this.status >= 500);
  }

  get rateLimited(): boolean {
    return this.status === 429;
  }
}

export type MetaCapiDeliveryInput = {
  datasetId: string;
  accessToken: string;
  payload: MetaCapiPayload;
  testEventCode?: string;
};

export class MetaCapiProvider {
  constructor(
    private readonly graphBaseUrl = "https://graph.facebook.com",
    private readonly graphVersion = "v21.0",
  ) {}

  async send(input: MetaCapiDeliveryInput): Promise<{ fbtraceId?: string }> {
    const body = {
      ...input.payload,
      access_token: input.accessToken,
      ...(input.testEventCode ? { test_event_code: input.testEventCode } : {}),
    };
    try {
      const response = await axios.post<{ events_received?: number; fbtrace_id?: string }>(
        `${this.graphBaseUrl.replace(/\/$/, "")}/${this.graphVersion}/${encodeURIComponent(input.datasetId)}/events`,
        body,
        { headers: { Accept: "application/json", "Content-Type": "application/json" } },
      );
      if (response.data?.events_received !== input.payload.data.length) {
        throw new QualificationDeliveryError("Meta CAPI did not confirm every submitted event", 502);
      }
      return { ...(response.data.fbtrace_id ? { fbtraceId: response.data.fbtrace_id } : {}) };
    } catch (error) {
      if (axios.isAxiosError(error)) {
        const status = error.response?.status;
        throw new QualificationDeliveryError(
          "Meta CAPI request failed",
          status,
        );
      }
      throw error;
    }
  }
}
