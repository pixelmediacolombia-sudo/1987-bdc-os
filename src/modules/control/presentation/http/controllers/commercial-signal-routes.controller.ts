import type { Request, Response } from "express";
import type { Pool } from "pg";
import { UUID } from "@/features/contacts/presentation/http/contacts.route-helpers";
import {
  reportingUser,
  canViewDealerReports,
} from "@/features/reports/presentation/http/report-access";
import { auditReference } from "@/features/identity/presentation/http/routes/route-helpers";
import { CommercialSignalOperationsRepository } from "@/modules/control/infrastructure/persistence/postgres/commercial-signal-operations.repository";
import {
  SignalOperationError,
  type SignalChannel,
  type SignalEmitter,
  type SignalSource,
  type ReviewOutcome,
} from "@/modules/control/domain/signal-review.domain";

const CHANNELS = new Set(["whatsapp", "messenger", "instagram"]);
const EMITTERS = new Set(["ghl", "hgs_direct"]);

export class CommercialSignalRoutesController {
  private readonly repository: CommercialSignalOperationsRepository;

  constructor(private readonly pool: Pool) {
    this.repository = new CommercialSignalOperationsRepository(pool);
  }

  async list(request: Request, response: Response) {
    await this.handle(response, async () => {
      const dealerId = this.query(request, ["dealerId"]).dealerId;
      if (!(await this.operator(request, response, dealerId))) return;
      return this.repository.listRoutes(dealerId);
    });
  }

  async preview(request: Request, response: Response) {
    await this.handle(response, async () => {
      const choice = this.choice(request);
      if (!(await this.operator(request, response, choice.dealerId))) return;
      return this.repository.preview(choice);
    });
  }

  async stage(request: Request, response: Response) {
    await this.handle(response, async () => {
      const choice = this.choice(request);
      const user = await this.operator(request, response, choice.dealerId);
      if (!user) return;
      return this.repository.stage(choice, user, auditReference(request));
    });
  }

  async listReviews(request: Request, response: Response) {
    await this.handle(response, async () => {
      const query = this.query(request, ["dealerId", "channel", "offset"]);
      if (!(await this.operator(request, response, query.dealerId))) return;
      return this.repository.listReviews(
        query.dealerId,
        this.channel(query.channel),
        Number(query.offset ?? "0"),
      );
    });
  }

  async review(request: Request, response: Response) {
    await this.handle(response, async () => {
      const body = this.body(request, [
        "dealerId",
        "channel",
        "source",
        "recordId",
        "expectedFingerprint",
        "expectedReviewId",
        "outcome",
        "reference",
        "note",
        "confirm",
      ]);
      const dealerId = this.dealer(body.dealerId);
      const user = await this.operator(request, response, dealerId);
      if (!user) return;
      if (
        !["commercial", "legacy"].includes(body.source) ||
        !UUID.test(body.recordId) ||
        !(
          body.expectedReviewId === null ||
          (typeof body.expectedReviewId === "string" && UUID.test(body.expectedReviewId))
        ) ||
        typeof body.expectedFingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(body.expectedFingerprint) ||
        !["hold", "delivered", "not_delivered"].includes(body.outcome) ||
        body.confirm !== true
      )
        throw new SignalOperationError(
          400,
          "invalid_review",
          "Revisa el evento, resultado y confirmación de la conciliación.",
        );
      return this.repository.review(
        {
          dealerId,
          channel: this.channel(body.channel),
          source: body.source as SignalSource,
          recordId: body.recordId,
          expectedFingerprint: body.expectedFingerprint,
          expectedReviewId: body.expectedReviewId,
          outcome: body.outcome as ReviewOutcome,
          reference: this.text(body.reference, 5, 300),
          note: this.text(body.note, 10, 1000),
        },
        user,
        auditReference(request),
      );
    });
  }

  async history(request: Request, response: Response) {
    await this.handle(response, async () => {
      const query = this.query(request, ["dealerId", "channel"]);
      if (!(await this.operator(request, response, query.dealerId))) return;
      return this.repository.history(query.dealerId, this.channel(query.channel));
    });
  }

  async rollback(request: Request, response: Response) {
    await this.handle(response, async () => {
      const body = this.body(request, [
        "dealerId",
        "channel",
        "expectedVersion",
        "note",
        "confirm",
      ]);
      const dealerId = this.dealer(body.dealerId);
      const user = await this.operator(request, response, dealerId);
      if (!user) return;
      const historyId = request.params.historyId;
      if (
        typeof historyId !== "string" ||
        !UUID.test(historyId) ||
        body.confirm !== true ||
        !this.version(body.expectedVersion)
      ) {
        throw new SignalOperationError(
          400,
          "invalid_rollback",
          "Revisa el cambio, versión y confirmación de retorno.",
        );
      }
      return this.repository.rollback(
        dealerId,
        this.channel(body.channel),
        historyId,
        body.expectedVersion,
        this.text(body.note, 10, 1000),
        user,
        auditReference(request),
      );
    });
  }

  private choice(request: Request) {
    const body = this.body(request, ["dealerId", "channel", "emitter", "expectedVersion"]);
    if (!EMITTERS.has(body.emitter) || !this.version(body.expectedVersion)) {
      throw new SignalOperationError(
        400,
        "invalid_choice",
        "Revisa el emisor y la versión de la selección.",
      );
    }
    return {
      dealerId: this.dealer(body.dealerId),
      channel: this.channel(body.channel),
      emitter: body.emitter as SignalEmitter,
      expectedVersion: body.expectedVersion as number,
    };
  }

  private body(request: Request, keys: string[]): Record<string, any> {
    const body = request.body;
    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      Object.keys(body).some((key) => !keys.includes(key))
    ) {
      throw new SignalOperationError(400, "invalid_body", "Revisa los campos enviados.");
    }
    return body;
  }

  private query(request: Request, keys: string[]) {
    const query = request.query;
    if (
      Object.keys(query).some((key) => !keys.includes(key)) ||
      Object.values(query).some((value) => typeof value !== "string")
    ) {
      throw new SignalOperationError(400, "invalid_query", "Revisa el dealer, canal y página.");
    }
    if (
      query.offset !== undefined &&
      (!/^\d{1,5}$/.test(query.offset as string) || Number(query.offset) > 10000)
    ) {
      throw new SignalOperationError(
        400,
        "invalid_offset",
        "La página de conciliación no es válida.",
      );
    }
    return {
      dealerId: this.dealer(query.dealerId),
      channel: query.channel as string,
      offset: query.offset as string | undefined,
    };
  }

  private dealer(value: unknown): string {
    if (typeof value !== "string" || !UUID.test(value))
      throw new SignalOperationError(400, "invalid_dealer", "El dealer no es válido.");
    return value;
  }

  private channel(value: unknown): SignalChannel {
    if (typeof value !== "string" || !CHANNELS.has(value))
      throw new SignalOperationError(400, "invalid_channel", "El canal no es válido.");
    return value as SignalChannel;
  }

  private version(value: unknown): value is number {
    return Number.isSafeInteger(value) && Number(value) >= 0;
  }

  private text(value: unknown, min: number, max: number): string {
    if (typeof value !== "string" || value.trim().length < min || value.trim().length > max) {
      throw new SignalOperationError(
        400,
        "invalid_evidence",
        "Completa la referencia y la nota de revisión con la longitud indicada.",
      );
    }
    return value.trim();
  }

  private async operator(request: Request, response: Response, dealerId: string) {
    const user = await reportingUser(this.pool, request, response);
    if (!user) return;
    if (!(await canViewDealerReports(this.pool, user, dealerId))) {
      response.status(403).json({
        error:
          "Solo el gestor del dealer o el administrador global puede conciliar señales y preparar emisores.",
      });
      return;
    }
    return user;
  }

  private async handle(response: Response, action: () => Promise<unknown>) {
    try {
      const result = await action();
      if (!response.headersSent) response.json(result);
    } catch (error) {
      if (response.headersSent) return;
      if (error instanceof SignalOperationError)
        response.status(error.status).json({ error: error.message, code: error.code });
      else
        response.status(500).json({
          error:
            "No pudimos completar la operación de señales. Vuelve a consultar su estado antes de repetirla.",
        });
    }
  }
}
