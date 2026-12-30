import { createHash } from "node:crypto";
import { z } from "zod";

const opaqueId = z
  .string()
  .trim()
  .min(8)
  .max(160)
  .regex(/^[A-Za-z0-9._:-]+$/);
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const isoDate = z.string().refine((value) => !Number.isNaN(Date.parse(value)), "data invalida");
const timeZone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value }).format();
      return true;
    } catch {
      return false;
    }
  }, "fuso invalido");
const attendee = z
  .object({
    name: z.string().trim().min(1).max(200),
    email: z.string().email().max(254).optional(),
    phone: z
      .string()
      .regex(/^\+[1-9][0-9]{7,14}$/)
      .optional(),
  })
  .strict();
const binding = z
  .object({
    serviceRef: z.string().trim().min(1).max(160),
    practitionerRef: z.string().trim().min(1).max(160),
    durationMinutes: z.number().int().positive().max(1440),
    authorizedDate: localDate,
  })
  .strict();

export const commonAppointmentInputSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("appointment_slots"), date: localDate, timeZone, binding }).strict(),
  z
    .object({
      op: z.literal("book_appointment"),
      requestId: opaqueId,
      idempotencyRef: opaqueId,
      start: isoDate,
      timeZone,
      binding: binding.extend({ attendee }),
    })
    .strict(),
  z
    .object({
      op: z.literal("reschedule_appointment"),
      requestId: opaqueId,
      idempotencyRef: opaqueId,
      bookingUid: opaqueId,
      start: isoDate,
      timeZone,
      binding,
    })
    .strict(),
  z
    .object({
      op: z.literal("cancel_appointment"),
      requestId: opaqueId,
      idempotencyRef: opaqueId,
      bookingUid: opaqueId,
      reason: z.string().max(500).optional(),
    })
    .strict(),
]);

export type CommonAppointmentInput = z.infer<typeof commonAppointmentInputSchema>;
export type CommonAppointmentScope = { ownerId: number; tenantId: string; workspaceKey: string };
export type CommonAppointmentBooking = {
  uid: string;
  startTime: string;
  endTime: string;
  createdAt: string;
  updatedAt: string;
  eventTypeId: number | null;
  status: string;
  metadata: Record<string, string> | null;
  attendee: { name: string; email?: string; phone?: string } | null;
};
export interface CommonAppointmentDeps {
  resolveEventType(input: {
    ownerId: number;
    serviceRef: string;
  }): Promise<{ id: number; lengthMinutes: number } | null>;
  slots(input: { eventTypeId: number; date: string; timeZone: string }): Promise<string[]>;
  withProfessionalLock<T>(ownerId: number, action: () => Promise<T>): Promise<T>;
  findByRequest(
    input: CommonAppointmentScope & { requestId: string; requestKey: string }
  ): Promise<CommonAppointmentBooking | null>;
  findByUid(input: { ownerId: number; uid: string }): Promise<CommonAppointmentBooking | null>;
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
  markRequest(input: { uid: string; metadata: Record<string, string> }): Promise<void>;
  cancelBooking(input: { ownerId: number; uid: string; reason?: string }): Promise<{ success: boolean }>;
  now?: () => Date;
}

export class CommonAppointmentError extends Error {
  constructor(
    public readonly code:
      | "binding_not_found"
      | "binding_mismatch"
      | "request_conflict"
      | "slot_unavailable"
      | "not_found"
      | "failed",
    public readonly status: number
  ) {
    super(code);
  }
}

const META_TENANT = "nexusAppointmentTenant";
const META_WORKSPACE = "nexusAppointmentWorkspace";
const META_SERVICE = "nexusAppointmentService";
const META_PRACTITIONER = "nexusAppointmentPractitioner";
const META_PREVIOUS_UID = "nexusAppointmentPreviousUid";

function requestKeys(requestId: string) {
  const suffix = createHash("sha256").update(requestId).digest("hex");
  return {
    requestKey: `nexusAppointmentRequest_${suffix}`,
    fingerprintKey: `nexusAppointmentFingerprint_${suffix}`,
  };
}

function fingerprint(
  scope: CommonAppointmentScope,
  input: Exclude<CommonAppointmentInput, { op: "appointment_slots" }>
) {
  // O uid muda quando A vira B. A referência opaca vem do motor clínico e prende o receipt
  // ao operador/location/paciente/consulta/op/start autorizados sem confiar no navegador.
  const stableInput =
    input.op === "book_appointment"
      ? input
      : Object.fromEntries(Object.entries(input).filter(([key]) => key !== "bookingUid"));
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...stableInput,
        ownerId: scope.ownerId,
        tenantId: scope.tenantId,
        workspaceKey: scope.workspaceKey,
      })
    )
    .digest("hex");
}
function result(booking: CommonAppointmentBooking, replayed: boolean) {
  return {
    uid: booking.uid,
    previousUid: booking.metadata?.[META_PREVIOUS_UID] ?? null,
    status: booking.status,
    start: booking.startTime,
    end: booking.endTime,
    occurredAt: booking.status === "cancelled" ? booking.updatedAt : booking.createdAt,
    replayed,
  };
}
function dateInZone(instant: string, zone: string) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(instant));
  const values = new Map(parts.map((part) => [part.type, part.value]));
  return `${values.get("year")}-${values.get("month")}-${values.get("day")}`;
}

export async function runCommonAppointmentOp(
  scope: CommonAppointmentScope,
  input: CommonAppointmentInput,
  deps: CommonAppointmentDeps
) {
  if (input.op === "appointment_slots") {
    const eventType = await deps.resolveEventType({
      ownerId: scope.ownerId,
      serviceRef: input.binding.serviceRef,
    });
    if (!eventType) throw new CommonAppointmentError("binding_not_found", 404);
    if (
      eventType.lengthMinutes !== input.binding.durationMinutes ||
      input.date !== input.binding.authorizedDate
    )
      throw new CommonAppointmentError("binding_mismatch", 409);
    const now = (deps.now ?? (() => new Date()))().getTime();
    const slots = await deps.slots({ eventTypeId: eventType.id, date: input.date, timeZone: input.timeZone });
    return {
      slots: Array.from(new Set(slots.map((slot) => new Date(slot).toISOString())))
        .filter((slot) => Date.parse(slot) > now)
        .sort(),
    };
  }
  const expected = fingerprint(scope, input);
  const { requestKey, fingerprintKey } = requestKeys(input.requestId);
  const replay = await deps.findByRequest({ ...scope, requestId: input.requestId, requestKey });
  if (replay) {
    if (replay.metadata?.[fingerprintKey] !== expected)
      throw new CommonAppointmentError("request_conflict", 409);
    if (input.op !== "cancel_appointment" || replay.status === "cancelled") return result(replay, true);
  }
  if (input.op === "cancel_appointment") {
    return deps.withProfessionalLock(scope.ownerId, async () => {
      const lockedReplay = await deps.findByRequest({ ...scope, requestId: input.requestId, requestKey });
      if (lockedReplay?.metadata?.[fingerprintKey] !== undefined) {
        if (lockedReplay.metadata[fingerprintKey] !== expected)
          throw new CommonAppointmentError("request_conflict", 409);
        if (lockedReplay.status === "cancelled") return result(lockedReplay, true);
      }
      const current = await deps.findByUid({ ownerId: scope.ownerId, uid: input.bookingUid });
      if (
        !current ||
        !["accepted", "pending"].includes(current.status) ||
        current.metadata?.nexusClinicalReturnCorrelation
      )
        throw new CommonAppointmentError("not_found", 404);
      const metadata = {
        ...(current.metadata ?? {}),
        [requestKey]: input.requestId,
        [fingerprintKey]: expected,
        [META_TENANT]: scope.tenantId,
        [META_WORKSPACE]: scope.workspaceKey,
      };
      await deps.markRequest({ uid: current.uid, metadata });
      let done: { success: boolean };
      try {
        done = await deps.cancelBooking({
          ownerId: scope.ownerId,
          uid: current.uid,
          ...(input.reason ? { reason: input.reason } : {}),
        });
      } catch (error) {
        const status = (error as { statusCode?: unknown })?.statusCode;
        if (status === 400 || status === 404) throw new CommonAppointmentError("not_found", 404);
        throw new CommonAppointmentError("failed", 502);
      }
      if (!done.success) throw new CommonAppointmentError("failed", 502);
      const persisted = await deps.findByUid({ ownerId: scope.ownerId, uid: current.uid });
      if (!persisted || persisted.status !== "cancelled") throw new CommonAppointmentError("failed", 502);
      return result(persisted, false);
    });
  }
  const eventType = await deps.resolveEventType({
    ownerId: scope.ownerId,
    serviceRef: input.binding.serviceRef,
  });
  if (!eventType) throw new CommonAppointmentError("binding_not_found", 404);
  if (eventType.lengthMinutes !== input.binding.durationMinutes)
    throw new CommonAppointmentError("binding_mismatch", 409);
  const start = new Date(input.start).toISOString();
  if (
    Date.parse(start) <= (deps.now ?? (() => new Date()))().getTime() ||
    dateInZone(start, input.timeZone) !== input.binding.authorizedDate
  )
    throw new CommonAppointmentError("slot_unavailable", 409);
  const end = new Date(Date.parse(start) + eventType.lengthMinutes * 60_000);
  return deps.withProfessionalLock(scope.ownerId, async () => {
    const lockedReplay = await deps.findByRequest({ ...scope, requestId: input.requestId, requestKey });
    if (lockedReplay) {
      if (lockedReplay.metadata?.[fingerprintKey] !== expected)
        throw new CommonAppointmentError("request_conflict", 409);
      return result(lockedReplay, true);
    }
    const current =
      input.op === "reschedule_appointment"
        ? await deps.findByUid({ ownerId: scope.ownerId, uid: input.bookingUid })
        : null;
    if (
      input.op === "reschedule_appointment" &&
      (!current ||
        !["accepted", "pending"].includes(current.status) ||
        current.eventTypeId !== eventType.id ||
        current.metadata?.nexusClinicalReturnCorrelation ||
        (current.metadata?.[META_TENANT] !== undefined && current.metadata[META_TENANT] !== scope.tenantId) ||
        (current.metadata?.[META_WORKSPACE] !== undefined &&
          current.metadata[META_WORKSPACE] !== scope.workspaceKey) ||
        (current.metadata?.[META_SERVICE] !== undefined &&
          current.metadata[META_SERVICE] !== input.binding.serviceRef) ||
        !current.attendee)
    )
      throw new CommonAppointmentError("not_found", 404);
    // Sem receipt não transformamos uma repetição tardia num segundo A→B/B→C. O metadata do
    // booking é o ledger durável e segue a retenção nativa da própria reserva, sem TTL paralelo.
    if (current && current.startTime === start) throw new CommonAppointmentError("request_conflict", 409);
    if (
      await deps.hasProfessionalConflict({
        ownerId: scope.ownerId,
        eventTypeId: eventType.id,
        start: new Date(start),
        end,
        ...(current ? { excludeUid: current.uid } : {}),
      })
    )
      throw new CommonAppointmentError("slot_unavailable", 409);
    const metadata = {
      nexusOrigin: "agenda_ia",
      [requestKey]: input.requestId,
      [fingerprintKey]: expected,
      [META_TENANT]: scope.tenantId,
      [META_WORKSPACE]: scope.workspaceKey,
      [META_SERVICE]: input.binding.serviceRef,
      [META_PRACTITIONER]: input.binding.practitionerRef,
      ...(current ? { [META_PREVIOUS_UID]: current.uid } : {}),
    };
    let created: { uid: string | null };
    try {
      created = await deps.createBooking({
        ownerId: scope.ownerId,
        eventTypeId: eventType.id,
        start,
        timeZone: input.timeZone,
        attendee: input.op === "book_appointment" ? input.binding.attendee : current!.attendee!,
        metadata,
        ...(current ? { rescheduleUid: current.uid } : {}),
      });
    } catch (error) {
      // 400/409 do motor acontecem antes de gravar (fora da janela, ocupado no calendario externo):
      // conflito limpo. O resto pode ter gravado e continua incerto para quem chamou.
      const status = (error as { statusCode?: unknown })?.statusCode;
      if (status === 400 || status === 409) throw new CommonAppointmentError("slot_unavailable", 409);
      throw new CommonAppointmentError("failed", 502);
    }
    if (!created.uid) throw new CommonAppointmentError("failed", 502);
    const persisted = await deps.findByUid({ ownerId: scope.ownerId, uid: created.uid });
    if (
      !persisted ||
      !["accepted", "pending"].includes(persisted.status) ||
      persisted.eventTypeId !== eventType.id ||
      persisted.startTime !== start ||
      persisted.endTime !== end.toISOString() ||
      persisted.metadata?.[fingerprintKey] !== expected
    )
      throw new CommonAppointmentError("failed", 502);
    return result(persisted, false);
  });
}
