// @vitest-environment node
// Atualizado: 2026-12-02 15:16 BRT. Corrida, estados terminais e promoção pending -> accepted.
import { describe, expect, it, vi } from "vitest";
import {
  type ClinicalReturnBooking,
  type ClinicalReturnDeps,
  ClinicalReturnError,
  clinicalReturnInputSchema,
  runClinicalReturnOp,
} from "./clinicalReturn";

const OWNER = 71;
const NOW = new Date("2026-12-02T12:00:00.000Z");
const START = "2026-12-10T13:00:00.000Z";
const END = "2026-12-10T13:30:00.000Z";
const CORRELATION = "ret_01KB6Q3X9Y0ABCDEF123456789";
const REQUEST = "req_01KB6Q49E50ABCDEF123456789";
const SERVICE = "service-consulta-retorno";
const SCOPE = { ownerId: OWNER, tenantId: "tenant-1", workspaceKey: "location-1" };
const BINDING = {
  serviceRef: SERVICE,
  practitionerRef: "practitioner-ana",
  durationMinutes: 30,
  authorizedDate: "2026-12-10",
  attendee: { name: "Ana", email: "ana@example.com", phone: "+5511999990000" },
};

function booking(over: Partial<ClinicalReturnBooking> = {}): ClinicalReturnBooking {
  return {
    uid: "booking-uid-12345678",
    startTime: START,
    endTime: END,
    createdAt: NOW.toISOString(),
    eventTypeId: 11,
    status: "accepted",
    metadata: null,
    ...over,
  };
}

function deps(over: Partial<ClinicalReturnDeps> = {}): ClinicalReturnDeps {
  let createdMetadata: Record<string, string> | null = null;
  const base: ClinicalReturnDeps = {
    resolveEventType: vi.fn(async () => ({ id: 11, lengthMinutes: 30 })),
    slots: vi.fn(async () => [START, "2026-12-02T11:00:00.000Z", START]),
    withClinicalReturnLock: vi.fn(async (_input, action) => action()),
    findByRequest: vi.fn(async () => null),
    findLatest: vi.fn(async () => null),
    findByUid: vi.fn(async (uid) => booking({ uid, metadata: createdMetadata })),
    hasProfessionalConflict: vi.fn(async () => false),
    createBooking: vi.fn(async (input) => {
      createdMetadata = input.metadata;
      return { uid: "new-booking-uid-12345678" };
    }),
    now: () => NOW,
  };
  return { ...base, ...over };
}

const bookInput = () =>
  clinicalReturnInputSchema.parse({
    op: "book_clinical_return",
    correlationId: CORRELATION,
    requestId: REQUEST,
    start: START,
    timeZone: "America/Sao_Paulo",
    binding: BINDING,
  });

describe("retorno clinico na Agenda", () => {
  it("recusa IDs clinicos, eventType e callback livres", () => {
    for (const extra of [
      { patientId: "PAT-1" },
      { sourceAppointmentId: "APT-1" },
      { professionalId: "DOC-1" },
      { eventTypeId: 11 },
      { callbackUrl: "https://example.test/callback" },
    ]) {
      expect(
        clinicalReturnInputSchema.safeParse({
          ...bookInput(),
          ...extra,
        }).success
      ).toBe(false);
    }
  });

  it("lista apenas slots futuros do servico e data vinculados", async () => {
    const d = deps();
    const input = clinicalReturnInputSchema.parse({
      op: "clinical_return_slots",
      correlationId: CORRELATION,
      date: "2026-12-10",
      timeZone: "America/Sao_Paulo",
      binding: BINDING,
    });
    await expect(runClinicalReturnOp(SCOPE, input, d)).resolves.toEqual({
      slots: [START],
      currentBooking: null,
    });
    expect(d.slots).toHaveBeenCalledWith({
      eventTypeId: 11,
      date: "2026-12-10",
      timeZone: "America/Sao_Paulo",
    });
    const wrongDate = clinicalReturnInputSchema.parse({ ...input, date: "2026-12-11" });
    await expect(runClinicalReturnOp(SCOPE, wrongDate, d)).rejects.toMatchObject({
      code: "binding_mismatch",
      status: 409,
    });
  });

  it("reserva sob lock do profissional e grava somente referencias opacas", async () => {
    const d = deps();
    await expect(runClinicalReturnOp(SCOPE, bookInput(), d)).resolves.toEqual({
      uid: "new-booking-uid-12345678",
      operation: "booked",
      status: "accepted",
      replayed: false,
      start: START,
      end: END,
      occurredAt: NOW.toISOString(),
    });
    expect(d.withClinicalReturnLock).toHaveBeenCalledWith(
      { ...SCOPE, correlationId: CORRELATION },
      expect.any(Function)
    );
    expect(d.hasProfessionalConflict).toHaveBeenCalledWith({
      ownerId: OWNER,
      eventTypeId: 11,
      start: new Date(START),
      end: new Date(END),
    });
    expect(d.createBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: OWNER,
        eventTypeId: 11,
        metadata: expect.objectContaining({
          nexusOrigin: "clinical_return",
          nexusClinicalReturnCorrelation: CORRELATION,
          nexusClinicalReturnRequest: REQUEST,
          nexusClinicalReturnService: SERVICE,
          nexusClinicalReturnPractitioner: BINDING.practitionerRef,
          nexusClinicalReturnTenant: SCOPE.tenantId,
          nexusClinicalReturnWorkspace: SCOPE.workspaceKey,
        }),
      })
    );
  });

  it("replay do mesmo request devolve o booking; payload divergente falha fechado", async () => {
    const first = deps();
    await runClinicalReturnOp(SCOPE, bookInput(), first);
    const createdInput = vi.mocked(first.createBooking).mock.calls[0][0];
    const existing = booking({ metadata: createdInput.metadata });
    const replay = deps({ findByRequest: vi.fn(async () => existing) });
    await expect(runClinicalReturnOp(SCOPE, bookInput(), replay)).resolves.toMatchObject({
      uid: existing.uid,
      replayed: true,
    });
    expect(replay.createBooking).not.toHaveBeenCalled();

    const divergent = deps({
      findByRequest: vi.fn(async () =>
        booking({ metadata: { ...createdInput.metadata, nexusClinicalReturnFingerprint: "outro" } })
      ),
    });
    await expect(runClinicalReturnOp(SCOPE, bookInput(), divergent)).rejects.toMatchObject({
      code: "request_conflict",
      status: 409,
    });
  });

  it("recusa concorrencia do mesmo profissional mesmo em outro tipo de evento", async () => {
    const d = deps({ hasProfessionalConflict: vi.fn(async () => true) });
    await expect(runClinicalReturnOp(SCOPE, bookInput(), d)).rejects.toMatchObject({
      code: "slot_unavailable",
      status: 409,
    });
    expect(d.createBooking).not.toHaveBeenCalled();
  });

  it("serializa a mesma correlacao em profissionais diferentes", async () => {
    let tail = Promise.resolve();
    let current: ClinicalReturnBooking | null = null;
    let creates = 0;
    const d = deps({
      resolveEventType: vi.fn(async ({ ownerId }) => ({ id: ownerId, lengthMinutes: 30 })),
      withClinicalReturnLock: vi.fn(async (_input, action) => {
        const previous = tail;
        let releaseTail!: () => void;
        tail = new Promise<void>((resolve) => {
          releaseTail = resolve;
        });
        await previous;
        try {
          return await action();
        } finally {
          releaseTail();
        }
      }),
      findLatest: vi.fn(async () => current),
      createBooking: vi.fn(async (input) => {
        creates += 1;
        current = booking({
          uid: `created-${creates}`,
          eventTypeId: input.eventTypeId,
          metadata: input.metadata,
        });
        return { uid: current.uid };
      }),
      findByUid: vi.fn(async () => current),
    });
    const results = await Promise.allSettled([
      runClinicalReturnOp(SCOPE, bookInput(), d),
      runClinicalReturnOp(
        { ...SCOPE, ownerId: 72 },
        clinicalReturnInputSchema.parse({
          ...bookInput(),
          binding: { ...BINDING, practitionerRef: "practitioner-bia" },
        }),
        d
      ),
    ]);
    expect(creates).toBe(1);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  });

  it("remarca pela correlacao atual, exclui o proprio uid e mantem a trava", async () => {
    const current = booking({
      startTime: "2026-12-09T13:00:00.000Z",
      endTime: "2026-12-09T13:30:00.000Z",
    });
    const d = deps({ findLatest: vi.fn(async () => current) });
    const input = clinicalReturnInputSchema.parse({
      ...bookInput(),
      op: "reschedule_clinical_return",
    });
    await expect(runClinicalReturnOp(SCOPE, input, d)).resolves.toMatchObject({
      operation: "rescheduled",
      status: "accepted",
      replayed: false,
      previousUid: current.uid,
      occurredAt: NOW.toISOString(),
    });
    expect(d.hasProfessionalConflict).toHaveBeenCalledWith(
      expect.objectContaining({ excludeUid: current.uid })
    );
    expect(d.createBooking).toHaveBeenCalledWith(expect.objectContaining({ rescheduleUid: current.uid }));
  });

  it("reagenda depois de cancelamento sem tentar ressuscitar a reserva terminal", async () => {
    const cancelled = booking({
      uid: "cancelled-booking-12345678",
      status: "cancelled",
      startTime: "2026-12-09T13:00:00.000Z",
      endTime: "2026-12-09T13:30:00.000Z",
    });
    const d = deps({ findLatest: vi.fn(async () => cancelled) });
    const input = clinicalReturnInputSchema.parse({
      ...bookInput(),
      op: "reschedule_clinical_return",
    });
    await expect(runClinicalReturnOp(SCOPE, input, d)).resolves.toMatchObject({
      operation: "rescheduled",
      previousUid: cancelled.uid,
      status: "accepted",
    });
    expect(d.createBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ nexusClinicalReturnPreviousUid: cancelled.uid }),
      })
    );
    expect(vi.mocked(d.createBooking).mock.calls[0][0]).not.toHaveProperty("rescheduleUid");
  });

  it("book depois de terminal devolve a linhagem para atualizar a projeção antiga", async () => {
    const cancelled = booking({
      uid: "cancelled-booking-12345678",
      status: "cancelled",
      startTime: "2026-12-09T13:00:00.000Z",
      endTime: "2026-12-09T13:30:00.000Z",
    });
    const d = deps({ findLatest: vi.fn(async () => cancelled) });
    await expect(runClinicalReturnOp(SCOPE, bookInput(), d)).resolves.toMatchObject({
      operation: "rescheduled",
      previousUid: cancelled.uid,
      status: "accepted",
    });
    const write = vi.mocked(d.createBooking).mock.calls[0][0];
    expect(write.metadata.nexusClinicalReturnPreviousUid).toBe(cancelled.uid);
    expect(write).not.toHaveProperty("rescheduleUid");
  });

  it("expõe cancelado ou recusado como prova terminal, sem confundir com reserva ativa", async () => {
    for (const status of ["cancelled", "rejected"]) {
      const terminal = booking({ status });
      const d = deps({ findLatest: vi.fn(async () => terminal) });
      const input = clinicalReturnInputSchema.parse({
        op: "clinical_return_slots",
        correlationId: CORRELATION,
        date: "2026-12-10",
        timeZone: "America/Sao_Paulo",
        binding: BINDING,
      });
      await expect(runClinicalReturnOp(SCOPE, input, d)).resolves.toMatchObject({
        currentBooking: { uid: terminal.uid, status },
      });
    }
  });

  it("reflete a transição pending para accepted na mesma correlação", async () => {
    let status = "pending";
    const current = booking();
    const d = deps({ findLatest: vi.fn(async () => ({ ...current, status })) });
    const input = clinicalReturnInputSchema.parse({
      op: "clinical_return_slots",
      correlationId: CORRELATION,
      date: "2026-12-10",
      timeZone: "America/Sao_Paulo",
      binding: BINDING,
    });
    await expect(runClinicalReturnOp(SCOPE, input, d)).resolves.toMatchObject({
      currentBooking: { uid: current.uid, status: "pending" },
    });
    status = "accepted";
    await expect(runClinicalReturnOp(SCOPE, input, d)).resolves.toMatchObject({
      currentBooking: { uid: current.uid, status: "accepted" },
    });
  });

  it("slots mostram a reserva atual mesmo ao consultar outro profissional", async () => {
    const current = booking();
    const d = deps({ findLatest: vi.fn(async () => current) });
    const input = clinicalReturnInputSchema.parse({
      op: "clinical_return_slots",
      correlationId: CORRELATION,
      date: "2026-12-10",
      timeZone: "America/Sao_Paulo",
      binding: BINDING,
    });
    await expect(runClinicalReturnOp(SCOPE, input, d)).resolves.toMatchObject({
      currentBooking: {
        uid: current.uid,
        previousUid: null,
        status: current.status,
        start: current.startTime,
        end: current.endTime,
        occurredAt: current.createdAt,
        practitionerRef: null,
        serviceRef: null,
      },
    });
    expect(d.findLatest).toHaveBeenCalledWith({
      tenantId: SCOPE.tenantId,
      workspaceKey: SCOPE.workspaceKey,
      correlationId: CORRELATION,
    });
  });

  it("falha fechado sem binding unico, com duracao divergente ou data fora da politica", async () => {
    await expect(
      runClinicalReturnOp(SCOPE, bookInput(), deps({ resolveEventType: vi.fn(async () => null) }))
    ).rejects.toMatchObject({ code: "binding_not_found", status: 404 });
    await expect(
      runClinicalReturnOp(
        SCOPE,
        bookInput(),
        deps({ resolveEventType: vi.fn(async () => ({ id: 11, lengthMinutes: 60 })) })
      )
    ).rejects.toMatchObject({ code: "binding_mismatch", status: 409 });
    const wrongDay = { ...bookInput(), start: "2026-12-11T13:00:00.000Z" };
    await expect(runClinicalReturnOp(SCOPE, wrongDay, deps())).rejects.toBeInstanceOf(ClinicalReturnError);
  });
});
