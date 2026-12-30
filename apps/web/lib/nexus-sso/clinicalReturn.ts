// Criado: 2026-12-02 13:27 BRT. Atualizado: 2026-12-02 15:16 BRT.
// Contrato da Agenda para retorno clinico preparado pelo motor e assinado pelo Nexus.
import { createHash } from "node:crypto";
import { z } from "zod";

const opaqueId = z
  .string()
  .trim()
  .min(8)
  .max(160)
  .regex(/^[A-Za-z0-9._:-]+$/);
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const phone = z.string().regex(/^\+[1-9][0-9]{7,14}$/);
const timeZone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .default("America/Sao_Paulo")
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value }).format();
      return true;
    } catch {
      return false;
    }
  }, "fuso invalido");
const isoDate = z.string().refine((value) => !Number.isNaN(Date.parse(value)), "data invalida");

const clinicalBindingSchema = z
  .object({
    serviceRef: z.string().trim().min(1).max(160),
    practitionerRef: z.string().trim().min(1).max(160),
    durationMinutes: z.number().int().min(1).max(1440),
    authorizedDate: localDate,
    attendee: z
      .object({
        name: z.string().trim().min(1).max(200),
        email: z.string().email().max(254).optional(),
        phone: phone.optional(),
      })
      .strict(),
  })
  .strict();

export const clinicalReturnInputSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("clinical_return_slots"),
      correlationId: opaqueId,
      date: localDate,
      timeZone,
      binding: clinicalBindingSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal("book_clinical_return"),
      correlationId: opaqueId,
      requestId: opaqueId,
      start: isoDate,
      timeZone,
      binding: clinicalBindingSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal("reschedule_clinical_return"),
      correlationId: opaqueId,
      requestId: opaqueId,
      start: isoDate,
      timeZone,
      binding: clinicalBindingSchema,
    })
    .strict(),
]);

export type ClinicalReturnInput = z.infer<typeof clinicalReturnInputSchema>;
export type ClinicalReturnScope = {
  ownerId: number;
  tenantId: string;
  workspaceKey: string;
};

export type ClinicalReturnBooking = {
  uid: string;
  startTime: string;
  endTime: string;
  createdAt: string;
  eventTypeId: number | null;
  status: string;
  metadata: Record<string, string> | null;
};

export interface ClinicalReturnDeps {
  resolveEventType(input: {
    ownerId: number;
    serviceRef: string;
  }): Promise<{ id: number; lengthMinutes: number } | null>;
  slots(input: { eventTypeId: number; date: string; timeZone: string }): Promise<string[]>;
  withClinicalReturnLock<T>(
    input: ClinicalReturnScope & { correlationId: string },
    action: () => Promise<T>
  ): Promise<T>;
  findByRequest(input: {
    tenantId: string;
    workspaceKey: string;
    correlationId: string;
    requestId: string;
  }): Promise<ClinicalReturnBooking | null>;
  findLatest(input: {
    tenantId: string;
    workspaceKey: string;
    correlationId: string;
  }): Promise<ClinicalReturnBooking | null>;
  findByUid(uid: string): Promise<ClinicalReturnBooking | null>;
  hasProfessionalConflict(input: {
    ownerId: number;
    eventTypeId: number;
    start: Date;
    end: Date;
    excludeUid?: string;
  }): Promise<boolean>;
  createBooking(input: {
    ownerId: number;
    eventTypeId: number;
    start: string;
    timeZone: string;
    attendee: { name: string; email?: string; phone?: string };
    metadata: Record<string, string>;
    rescheduleUid?: string;
  }): Promise<{ uid: string | null }>;
  now?: () => Date;
}

export type ClinicalReturnErrorCode =
  | "binding_not_found"
  | "binding_mismatch"
  | "request_conflict"
  | "slot_unavailable"
  | "failed";

export class ClinicalReturnError extends Error {
  constructor(
    public readonly code: ClinicalReturnErrorCode,
    public readonly status: number
  ) {
    super(code);
  }
}

const META_CORRELATION = "nexusClinicalReturnCorrelation";
const META_REQUEST = "nexusClinicalReturnRequest";
const META_FINGERPRINT = "nexusClinicalReturnFingerprint";
const META_SERVICE = "nexusClinicalReturnService";
const META_PREVIOUS_UID = "nexusClinicalReturnPreviousUid";
const META_TENANT = "nexusClinicalReturnTenant";
const META_WORKSPACE = "nexusClinicalReturnWorkspace";
const META_PRACTITIONER = "nexusClinicalReturnPractitioner";
const ACTIVE_STATUSES = new Set(["accepted", "pending"]);
const TERMINAL_STATUSES = new Set(["cancelled", "canceled", "rejected"]);

function bookingState(booking: ClinicalReturnBooking | null) {
  if (!booking) return { active: null, terminal: null };
  const status = booking.status.toLowerCase();
  if (ACTIVE_STATUSES.has(status)) return { active: booking, terminal: null };
  if (TERMINAL_STATUSES.has(status)) return { active: null, terminal: booking };
  throw new ClinicalReturnError("failed", 502);
}

function dateInTimeZone(instant: string, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(instant));
  const byType = new Map(parts.map((part) => [part.type, part.value]));
  return `${byType.get("year")}-${byType.get("month")}-${byType.get("day")}`;
}

function fingerprint(
  scope: ClinicalReturnScope,
  input: Exclude<ClinicalReturnInput, { op: "clinical_return_slots" }>
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        op: input.op,
        correlationId: input.correlationId,
        requestId: input.requestId,
        start: new Date(input.start).toISOString(),
        timeZone: input.timeZone,
        serviceRef: input.binding.serviceRef,
        practitionerRef: input.binding.practitionerRef,
        durationMinutes: input.binding.durationMinutes,
        ownerId: scope.ownerId,
        tenantId: scope.tenantId,
        workspaceKey: scope.workspaceKey,
      })
    )
    .digest("hex");
}

function bookingResult(
  input: Exclude<ClinicalReturnInput, { op: "clinical_return_slots" }>,
  booking: ClinicalReturnBooking,
  replayed: boolean
) {
  const previousUid = booking.metadata?.[META_PREVIOUS_UID] ?? null;
  return {
    uid: booking.uid,
    operation:
      input.op === "reschedule_clinical_return" || previousUid
        ? ("rescheduled" as const)
        : ("booked" as const),
    status: booking.status,
    replayed,
    start: booking.startTime,
    end: booking.endTime,
    occurredAt: booking.createdAt,
    ...(previousUid ? { previousUid } : {}),
  };
}

async function resolveBinding(
  scope: ClinicalReturnScope,
  input: ClinicalReturnInput,
  deps: ClinicalReturnDeps
) {
  const eventType = await deps.resolveEventType({
    ownerId: scope.ownerId,
    serviceRef: input.binding.serviceRef,
  });
  if (!eventType) throw new ClinicalReturnError("binding_not_found", 404);
  if (eventType.lengthMinutes !== input.binding.durationMinutes) {
    throw new ClinicalReturnError("binding_mismatch", 409);
  }
  return eventType;
}

export async function runClinicalReturnOp(
  scope: ClinicalReturnScope,
  input: ClinicalReturnInput,
  deps: ClinicalReturnDeps
) {
  const eventType = await resolveBinding(scope, input, deps);
  if (input.op === "clinical_return_slots") {
    if (input.date !== input.binding.authorizedDate) throw new ClinicalReturnError("binding_mismatch", 409);
    const now = (deps.now ?? (() => new Date()))().getTime();
    const slots = await deps.slots({ eventTypeId: eventType.id, date: input.date, timeZone: input.timeZone });
    const latest = await deps.findLatest({
      tenantId: scope.tenantId,
      workspaceKey: scope.workspaceKey,
      correlationId: input.correlationId,
    });
    return {
      slots: Array.from(new Set(slots.map((slot) => new Date(slot).toISOString())))
        .filter((slot) => Date.parse(slot) > now)
        .sort(),
      currentBooking: latest
        ? {
            uid: latest.uid,
            previousUid: latest.metadata?.[META_PREVIOUS_UID] ?? null,
            status: latest.status,
            start: latest.startTime,
            end: latest.endTime,
            occurredAt: latest.createdAt,
            practitionerRef: latest.metadata?.[META_PRACTITIONER] ?? null,
            serviceRef: latest.metadata?.[META_SERVICE] ?? null,
          }
        : null,
    };
  }

  const now = (deps.now ?? (() => new Date()))();
  const normalizedStart = new Date(input.start).toISOString();
  if (Date.parse(normalizedStart) <= now.getTime()) throw new ClinicalReturnError("slot_unavailable", 409);
  if (dateInTimeZone(normalizedStart, input.timeZone) !== input.binding.authorizedDate) {
    throw new ClinicalReturnError("binding_mismatch", 409);
  }
  const end = new Date(Date.parse(normalizedStart) + input.binding.durationMinutes * 60_000);
  const expectedFingerprint = fingerprint(scope, input);

  return deps.withClinicalReturnLock({ ...scope, correlationId: input.correlationId }, async () => {
    const replay = await deps.findByRequest({
      tenantId: scope.tenantId,
      workspaceKey: scope.workspaceKey,
      correlationId: input.correlationId,
      requestId: input.requestId,
    });
    if (replay) {
      if (replay.metadata?.[META_FINGERPRINT] !== expectedFingerprint) {
        throw new ClinicalReturnError("request_conflict", 409);
      }
      return bookingResult(input, replay, true);
    }

    const latest = await deps.findLatest({
      tenantId: scope.tenantId,
      workspaceKey: scope.workspaceKey,
      correlationId: input.correlationId,
    });
    const { active: current, terminal } = bookingState(latest);
    const previous = current ?? terminal;
    if (input.op === "book_clinical_return" && current) {
      if (
        current.eventTypeId !== eventType.id ||
        current.startTime !== normalizedStart ||
        current.endTime !== end.toISOString()
      ) {
        throw new ClinicalReturnError("request_conflict", 409);
      }
      return bookingResult(input, current, true);
    }
    if (input.op === "reschedule_clinical_return" && !current && !terminal) {
      throw new ClinicalReturnError("binding_not_found", 404);
    }
    if (
      input.op === "reschedule_clinical_return" &&
      current?.eventTypeId === eventType.id &&
      current.startTime === normalizedStart &&
      current.endTime === end.toISOString()
    ) {
      return bookingResult(input, current, true);
    }

    const conflict = await deps.hasProfessionalConflict({
      ownerId: scope.ownerId,
      eventTypeId: eventType.id,
      start: new Date(normalizedStart),
      end,
      ...(current ? { excludeUid: current.uid } : {}),
    });
    if (conflict) throw new ClinicalReturnError("slot_unavailable", 409);

    let created: { uid: string | null };
    try {
      created = await deps.createBooking({
        ownerId: scope.ownerId,
        eventTypeId: eventType.id,
        start: normalizedStart,
        timeZone: input.timeZone,
        attendee: input.binding.attendee,
        metadata: {
          nexusOrigin: "clinical_return",
          [META_CORRELATION]: input.correlationId,
          [META_REQUEST]: input.requestId,
          [META_FINGERPRINT]: expectedFingerprint,
          [META_SERVICE]: input.binding.serviceRef,
          [META_TENANT]: scope.tenantId,
          [META_WORKSPACE]: scope.workspaceKey,
          [META_PRACTITIONER]: input.binding.practitionerRef,
          ...(previous ? { [META_PREVIOUS_UID]: previous.uid } : {}),
        },
        ...(current ? { rescheduleUid: current.uid } : {}),
      });
    } catch (error) {
      const status = (error as { statusCode?: unknown })?.statusCode;
      if (status === 400 || status === 409) throw new ClinicalReturnError("slot_unavailable", 409);
      throw new ClinicalReturnError("failed", 502);
    }
    if (!created.uid) throw new ClinicalReturnError("failed", 502);
    const persisted = await deps.findByUid(created.uid);
    if (
      !persisted ||
      !["accepted", "pending"].includes(persisted.status) ||
      persisted.eventTypeId !== eventType.id ||
      persisted.startTime !== normalizedStart ||
      persisted.endTime !== end.toISOString() ||
      persisted.metadata?.[META_FINGERPRINT] !== expectedFingerprint
    ) {
      throw new ClinicalReturnError("failed", 502);
    }
    return bookingResult(input, persisted, false);
  });
}
