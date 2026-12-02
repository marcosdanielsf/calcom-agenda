// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  type CommonAppointmentBooking,
  type CommonAppointmentDeps,
  commonAppointmentInputSchema,
  runCommonAppointmentOp,
} from "./commonAppointment";

const NOW = new Date("2026-12-02T12:00:00.000Z");
const START = "2026-12-10T13:00:00.000Z";
const END = "2026-12-10T13:30:00.000Z";
const SCOPE = { ownerId: 71, tenantId: "tenant-1", workspaceKey: "location-1" };
const IDEMPOTENCY_REF = "authorized-command-ref-12345678";
const BINDING = {
  serviceRef: "service-consulta",
  practitionerRef: "practitioner-ana",
  durationMinutes: 30,
  authorizedDate: "2026-12-10",
};

function booking(over: Partial<CommonAppointmentBooking> = {}): CommonAppointmentBooking {
  return {
    uid: "booking-uid-12345678",
    startTime: START,
    endTime: END,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
    eventTypeId: 11,
    status: "accepted",
    metadata: null,
    attendee: { name: "Ana", email: "ana@example.com" },
    ...over,
  };
}
function deps(over: Partial<CommonAppointmentDeps> = {}): CommonAppointmentDeps {
  let row: CommonAppointmentBooking | null = null;
  const base: CommonAppointmentDeps = {
    resolveEventType: vi.fn(async () => ({ id: 11, lengthMinutes: 30 })),
    slots: vi.fn(async () => [START, START, "2026-12-02T11:00:00.000Z"]),
    withProfessionalLock: vi.fn(async (_owner, action) => action()),
    findByRequest: vi.fn(async () => null),
    findByUid: vi.fn(async () => row),
    hasProfessionalConflict: vi.fn(async () => false),
    createBooking: vi.fn(async (input) => {
      row = booking({
        uid: "new-booking-uid-12345678",
        eventTypeId: input.eventTypeId,
        metadata: input.metadata,
        attendee: input.attendee,
      });
      return { uid: row.uid };
    }),
    markRequest: vi.fn(async (input) => {
      if (row) row = { ...row, metadata: input.metadata };
    }),
    cancelBooking: vi.fn(async () => {
      if (row) row = { ...row, status: "cancelled" };
      return { success: true };
    }),
    now: () => NOW,
  };
  return { ...base, ...over };
}
const book = () =>
  commonAppointmentInputSchema.parse({
    op: "book_appointment",
    requestId: "request-common-123",
    idempotencyRef: IDEMPOTENCY_REF,
    start: START,
    timeZone: "America/Sao_Paulo",
    binding: { ...BINDING, attendee: { name: "Ana", email: "ana@example.com" } },
  });

describe("contrato comum da Agenda", () => {
  it("resolve slots por serviceRef sem aceitar eventTypeId livre", async () => {
    const input = commonAppointmentInputSchema.parse({
      op: "appointment_slots",
      date: "2026-12-10",
      timeZone: "America/Sao_Paulo",
      binding: BINDING,
    });
    await expect(runCommonAppointmentOp(SCOPE, input, deps())).resolves.toEqual({ slots: [START] });
    expect(commonAppointmentInputSchema.safeParse({ ...input, eventTypeId: 11 }).success).toBe(false);
  });

  it("reserva com requestId, trava e resposta persistida", async () => {
    const d = deps();
    await expect(runCommonAppointmentOp(SCOPE, book(), d)).resolves.toMatchObject({
      uid: "new-booking-uid-12345678",
      status: "accepted",
      replayed: false,
      start: START,
      end: END,
    });
    expect(d.withProfessionalLock).toHaveBeenCalledWith(SCOPE.ownerId, expect.any(Function));
    expect(d.createBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        eventTypeId: 11,
        metadata: expect.objectContaining({
          nexusAppointmentTenant: SCOPE.tenantId,
        }),
      })
    );
    expect(Object.values(vi.mocked(d.createBooking).mock.calls[0][0].metadata)).toContain(
      "request-common-123"
    );
  });

  it("recusa do motor antes de gravar vira conflito limpo; falha desconhecida continua incerta", async () => {
    const recusado = deps({
      createBooking: vi.fn(async () => {
        throw Object.assign(new Error("no_available_users_found_error"), { statusCode: 409 });
      }),
    });
    await expect(runCommonAppointmentOp(SCOPE, book(), recusado)).rejects.toMatchObject({
      code: "slot_unavailable",
      status: 409,
    });
    const caiu = deps({
      createBooking: vi.fn(async () => {
        throw new Error("connection reset");
      }),
    });
    await expect(runCommonAppointmentOp(SCOPE, book(), caiu)).rejects.toMatchObject({
      code: "failed",
      status: 502,
    });
  });

  it("replay igual e divergencia do mesmo request falham de forma deterministica", async () => {
    const first = deps();
    await runCommonAppointmentOp(SCOPE, book(), first);
    const metadata = vi.mocked(first.createBooking).mock.calls[0][0].metadata;
    const existing = booking({ metadata });
    const replay = deps({ findByRequest: vi.fn(async () => existing) });
    await expect(runCommonAppointmentOp(SCOPE, book(), replay)).resolves.toMatchObject({
      uid: existing.uid,
      replayed: true,
    });
    const cancelled = deps({
      findByRequest: vi.fn(async () => booking({ status: "cancelled", metadata })),
    });
    await expect(runCommonAppointmentOp(SCOPE, book(), cancelled)).resolves.toMatchObject({
      status: "cancelled",
      replayed: true,
    });
    expect(cancelled.createBooking).not.toHaveBeenCalled();
    const fingerprintKey = Object.keys(metadata).find((key) =>
      key.startsWith("nexusAppointmentFingerprint_")
    );
    expect(fingerprintKey).toBeDefined();
    const conflict = deps({
      findByRequest: vi.fn(async () => booking({ metadata: { ...metadata, [fingerprintKey!]: "outro" } })),
    });
    await expect(runCommonAppointmentOp(SCOPE, book(), conflict)).rejects.toMatchObject({
      code: "request_conflict",
      status: 409,
    });
  });

  it("serializa dois books concorrentes do mesmo request como um create e um replay", async () => {
    let tail = Promise.resolve();
    let saved: CommonAppointmentBooking | null = null;
    let creates = 0;
    const d = deps({
      withProfessionalLock: vi.fn(async (_owner, action) => {
        const previous = tail;
        let release!: () => void;
        tail = new Promise<void>((resolve) => {
          release = resolve;
        });
        await previous;
        try {
          return await action();
        } finally {
          release();
        }
      }),
      findByRequest: vi.fn(async () => saved),
      findByUid: vi.fn(async () => saved),
      createBooking: vi.fn(async (input) => {
        creates += 1;
        saved = booking({ uid: "concurrent-booking-uid", metadata: input.metadata });
        return { uid: saved.uid };
      }),
    });
    const results = await Promise.all([
      runCommonAppointmentOp(SCOPE, book(), d),
      runCommonAppointmentOp(SCOPE, book(), d),
    ]);
    expect(creates).toBe(1);
    expect(results.map((value) => ("replayed" in value ? value.replayed : null)).sort()).toEqual([
      false,
      true,
    ]);
  });

  it("remarca a reserva do dono e preserva previousUid", async () => {
    const current = booking({ startTime: "2026-12-10T12:00:00.000Z", endTime: "2026-12-10T12:30:00.000Z" });
    let persisted: CommonAppointmentBooking | null = current;
    const d = deps({
      findByUid: vi.fn(async ({ uid }) => (uid === current.uid ? current : persisted)),
      createBooking: vi.fn(async (input) => {
        persisted = booking({
          uid: "rescheduled-uid-12345678",
          metadata: input.metadata,
          attendee: current.attendee,
        });
        return { uid: persisted.uid };
      }),
    });
    const input = commonAppointmentInputSchema.parse({
      op: "reschedule_appointment",
      requestId: "request-reschedule-123",
      idempotencyRef: IDEMPOTENCY_REF,
      bookingUid: current.uid,
      start: START,
      timeZone: "America/Sao_Paulo",
      binding: BINDING,
    });
    await expect(runCommonAppointmentOp(SCOPE, input, d)).resolves.toMatchObject({
      uid: "rescheduled-uid-12345678",
      previousUid: current.uid,
      replayed: false,
    });
  });

  it("cancela com requestId marcado antes do efeito e relê status", async () => {
    const originalReceipt = { nexusAppointmentRequest_original: "request-common-123" };
    let current = booking({ metadata: originalReceipt });
    const d = deps({
      findByUid: vi.fn(async () => current),
      markRequest: vi.fn(async ({ metadata }) => {
        current = { ...current, metadata };
      }),
      cancelBooking: vi.fn(async () => {
        current = { ...current, status: "cancelled" };
        return { success: true };
      }),
    });
    const input = commonAppointmentInputSchema.parse({
      op: "cancel_appointment",
      requestId: "request-cancel-123",
      idempotencyRef: IDEMPOTENCY_REF,
      bookingUid: current.uid,
    });
    await expect(runCommonAppointmentOp(SCOPE, input, d)).resolves.toMatchObject({
      uid: current.uid,
      status: "cancelled",
      replayed: false,
    });
    expect(d.markRequest).toHaveBeenCalledBefore(vi.mocked(d.cancelBooking));
    expect(current.metadata).toMatchObject(originalReceipt);
  });

  it("recusa remarcar booking cancelado, de outro servico ou de outro workspace", async () => {
    const input = commonAppointmentInputSchema.parse({
      op: "reschedule_appointment",
      requestId: "request-reschedule-guard",
      idempotencyRef: IDEMPOTENCY_REF,
      bookingUid: "booking-uid-12345678",
      start: START,
      timeZone: "America/Sao_Paulo",
      binding: BINDING,
    });
    for (const current of [
      booking({ status: "cancelled" }),
      booking({ eventTypeId: 12 }),
      booking({ metadata: { nexusAppointmentWorkspace: "outra-location" } }),
      booking({ metadata: { nexusAppointmentService: "outro-servico" } }),
    ]) {
      await expect(
        runCommonAppointmentOp(SCOPE, input, deps({ findByUid: vi.fn(async () => current) }))
      ).rejects.toMatchObject({ code: "not_found", status: 404 });
    }
  });

  it("reconhece replay apos A virar B sem aceitar identidade ou comando diferente", async () => {
    const current = booking({
      uid: "booking-a-12345678",
      startTime: "2026-12-10T12:00:00.000Z",
      endTime: "2026-12-10T12:30:00.000Z",
    });
    let persisted: CommonAppointmentBooking | null = current;
    const firstDeps = deps({
      findByUid: vi.fn(async ({ uid }) => (uid === current.uid ? current : persisted)),
      createBooking: vi.fn(async (input) => {
        persisted = booking({
          uid: "booking-b-12345678",
          metadata: input.metadata,
          attendee: current.attendee,
        });
        return { uid: persisted.uid };
      }),
    });
    const first = commonAppointmentInputSchema.parse({
      op: "reschedule_appointment",
      requestId: "request-projected-replay",
      idempotencyRef: IDEMPOTENCY_REF,
      bookingUid: current.uid,
      start: START,
      timeZone: "America/Sao_Paulo",
      binding: BINDING,
    });
    await expect(runCommonAppointmentOp(SCOPE, first, firstDeps)).resolves.toMatchObject({
      uid: "booking-b-12345678",
      replayed: false,
    });
    const replay = { ...first, bookingUid: "booking-b-12345678" };
    const replayDeps = deps({ findByRequest: vi.fn(async () => persisted) });
    await expect(runCommonAppointmentOp(SCOPE, replay, replayDeps)).resolves.toMatchObject({
      uid: "booking-b-12345678",
      replayed: true,
    });
    await expect(
      runCommonAppointmentOp(SCOPE, { ...replay, idempotencyRef: "different-authorized-command" }, replayDeps)
    ).rejects.toMatchObject({ code: "request_conflict", status: 409 });
  });

  it("sem receipt recusa replay ou nova requisicao no mesmo start em vez de criar B para C", async () => {
    const current = booking({ uid: "booking-b-12345678" });
    const d = deps({ findByUid: vi.fn(async () => current) });
    const input = commonAppointmentInputSchema.parse({
      op: "reschedule_appointment",
      requestId: "request-without-receipt",
      idempotencyRef: IDEMPOTENCY_REF,
      bookingUid: current.uid,
      start: START,
      timeZone: "America/Sao_Paulo",
      binding: BINDING,
    });
    await expect(runCommonAppointmentOp(SCOPE, input, d)).rejects.toMatchObject({
      code: "request_conflict",
      status: 409,
    });
    await expect(
      runCommonAppointmentOp(SCOPE, { ...input, requestId: "new-request-same-hour" }, d)
    ).rejects.toMatchObject({ code: "request_conflict", status: 409 });
    expect(d.createBooking).not.toHaveBeenCalled();
  });
});
