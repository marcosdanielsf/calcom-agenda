import { HttpError } from "@calcom/lib/http-error";
import { Frequency } from "@calcom/prisma/zod-utils";
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createByOwnerHandler, NEXUS_OWNER_BOOKING_ORIGIN } from "./createByOwner.handler";
import { ZCreateByOwnerInputSchema } from "./createByOwner.schema";

const mockFindUnique = vi.fn();
const mockGridRoundRobins = vi.fn();
const mockFindSeries = vi.fn();
const mockSeriesLock = vi.fn();
const mockCreateBooking = vi.fn();
const mockGridServiceCollectives = vi.fn();
const mockValidateCollective = vi.fn();
vi.mock("@calcom/features/bookings/lib/nexusServiceCollective", () => ({
  gridServiceCollectivesFor: (...args: unknown[]) => mockGridServiceCollectives(...args),
  validateNexusServiceCollective: (...args: unknown[]) => mockValidateCollective(...args),
}));
const mockProfessionalLock = vi.fn(async (_ownerId: number, action: () => Promise<unknown>) => action());
const mockProfessionalConflict = vi.fn();

vi.mock("@calcom/prisma/withBookingSeriesLock", () => ({
  withBookingSeriesLock: async (_id: string, run: (acquired: boolean) => Promise<unknown>) =>
    run((await mockSeriesLock())[0].acquired),
}));
vi.mock("@calcom/prisma", () => ({
  prisma: {
    eventType: { findUnique: (...args: unknown[]) => mockFindUnique(...args) },
    booking: { findMany: (...args: unknown[]) => mockFindSeries(...args) },
  },
  default: {},
}));
vi.mock("../eventTypes/listWithTeam.handler", () => ({
  gridRoundRobinsFor: (...args: unknown[]) => mockGridRoundRobins(...args),
}));
vi.mock("@calcom/features/bookings/di/RegularBookingService.container", () => ({
  getRegularBookingService: () => ({ createBooking: mockCreateBooking }),
}));
vi.mock("@calcom/features/bookings/di/RecurringBookingService.container", async () => {
  const { RecurringBookingService } = await import(
    "@calcom/features/bookings/lib/service/RecurringBookingService"
  );
  return {
    getRecurringBookingService: () =>
      new RecurringBookingService({ regularBookingService: { createBooking: mockCreateBooking } }),
  };
});
vi.mock("@calcom/features/bookings/lib/professionalBookingLock", () => ({
  clinicalMappedIndividualOwner: (eventType: { userId: number | null; metadata?: unknown }) =>
    (eventType.metadata as { nexusServiceId?: string } | undefined)?.nexusServiceId ? eventType.userId : null,
  withProfessionalBookingLock: (ownerId: number, action: () => Promise<unknown>) =>
    mockProfessionalLock(ownerId, action),
  hasProfessionalBookingConflict: (input: unknown) => mockProfessionalConflict(input),
}));
const mockRateLimit = vi.fn();
vi.mock("@calcom/lib/checkRateLimitAndThrowError", () => ({
  checkRateLimitAndThrowError: (...args: unknown[]) => mockRateLimit(...args),
}));
const mockUsesNexusBooking = vi.fn(() => false);
vi.mock("@calcom/lib/nexus-booking/server", () => ({
  usesNexusBooking: () => mockUsesNexusBooking(),
}));

const input = {
  eventTypeId: 7,
  start: "2026-10-14T16:00:00.000Z",
  end: "2026-10-14T16:30:00.000Z",
  timeZone: "America/Sao_Paulo",
  attendee: { name: "Ana Cliente", email: "ana@example.com", phoneNumber: "+5511999998888" },
  notes: "Primeira consulta",
};
const ctx = { user: { id: 42, locale: "pt-BR" }, req: { headers: { host: "agenda.socialfy.me" } } };
const recurringType = {
  id: 7,
  userId: 42,
  owner: { timeZone: "America/New_York" },
  recurringEvent: { freq: Frequency.WEEKLY, interval: 1, count: 3 },
};
const recurringInput = {
  ...input,
  start: "2026-10-30T14:00:00.000Z",
  end: "2026-10-30T14:30:00.000Z",
  recurrence: { count: 3, requestId: "c4761a64-28b4-4a3e-89e7-6427315d9862" },
};

describe("createByOwnerHandler", () => {
  beforeEach(() => {
    mockGridServiceCollectives.mockReset();
    mockGridServiceCollectives.mockResolvedValue([]);
    mockValidateCollective.mockReset();
    mockValidateCollective.mockResolvedValue(undefined);
    mockFindUnique.mockReset();
    mockGridRoundRobins.mockReset();
    mockGridRoundRobins.mockResolvedValue([]);
    mockFindSeries.mockReset();
    mockSeriesLock.mockReset().mockResolvedValue([{ acquired: true }]);
    mockFindSeries.mockResolvedValue([]);
    mockCreateBooking.mockReset();
    mockCreateBooking.mockResolvedValue({ uid: "abc", id: 99 });
    mockRateLimit.mockReset();
    mockRateLimit.mockResolvedValue(undefined);
    mockProfessionalLock.mockClear();
    mockProfessionalConflict.mockReset();
    mockProfessionalConflict.mockResolvedValue(false);
    mockUsesNexusBooking.mockReturnValue(false);
  });

  it("tipo sem serviço clínico cria sem trava e sem checar sobreposição, como antes", async () => {
    mockFindUnique.mockResolvedValue({ id: 7, userId: 42 });
    mockProfessionalConflict.mockResolvedValue(true);

    await expect(createByOwnerHandler({ ctx, input })).resolves.toEqual({ uid: "abc", id: 99 });
    expect(mockProfessionalLock).not.toHaveBeenCalled();
    expect(mockProfessionalConflict).not.toHaveBeenCalled();
  });

  it("dono cria sob trava compartilhada e preserva os demais bypasses do fluxo", async () => {
    mockFindUnique.mockResolvedValue({ id: 7, userId: 42, metadata: { nexusServiceId: "svc" } });

    const result = await createByOwnerHandler({ ctx, input });

    expect(result).toEqual({ uid: "abc", id: 99 });
    expect(mockCreateBooking).toHaveBeenCalledTimes(1);
    expect(mockProfessionalLock).toHaveBeenCalledWith(42, expect.any(Function));
    expect(mockProfessionalConflict).toHaveBeenCalledWith({
      ownerId: 42,
      eventTypeId: input.eventTypeId,
      start: new Date(input.start),
      end: new Date(input.end),
    });
    const call = mockCreateBooking.mock.calls[0][0];
    expect(call.bookingMeta).toMatchObject({
      userId: 42,
      skipAvailabilityCheck: true,
      skipEventLimitsCheck: true,
      isOwnerBooking: true,
    });
    expect(mockRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ rateLimitingType: "core", identifier: "createByOwner:42" })
    );
    expect(call.bookingData).toMatchObject({
      eventTypeId: 7,
      start: input.start,
      end: input.end,
      timeZone: "America/Sao_Paulo",
      language: "pt-BR",
      metadata: { nexusOrigin: NEXUS_OWNER_BOOKING_ORIGIN },
      responses: {
        name: "Ana Cliente",
        email: "ana@example.com",
        attendeePhoneNumber: "+5511999998888",
        notes: "Primeira consulta",
      },
    });
  });

  it("recusa sobreposição antes de chamar o serviço de reserva", async () => {
    mockFindUnique.mockResolvedValue({ id: 7, userId: 42, metadata: { nexusServiceId: "svc" } });
    mockProfessionalConflict.mockResolvedValue(true);

    await expect(createByOwnerHandler({ ctx, input })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "professional_slot_unavailable",
    });
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("tipo de equipe (sem dono pessoal) é recusado mesmo para o anfitrião", async () => {
    mockFindUnique.mockResolvedValue({ id: 7, userId: null, teamId: 8 });
    await expect(createByOwnerHandler({ ctx, input: { ...input, hostId: 20 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("só agenda coletivo interno autorizado e mantém os limites e a disponibilidade", async () => {
    const serviceId = "b89a4267-044c-4cc1-99da-6f73d336ffc8";
    const collective = { eventTypeId: 7, teamId: 8, serviceId, hostIds: [20, 21] };
    mockFindUnique.mockResolvedValue({
      id: 7,
      userId: null,
      teamId: 8,
      metadata: { nexusCollectiveServiceId: serviceId },
    });
    await expect(createByOwnerHandler({ ctx, input })).rejects.toMatchObject({ code: "NOT_FOUND" });
    mockGridServiceCollectives.mockResolvedValue([collective]);
    mockValidateCollective.mockRejectedValueOnce(new HttpError({ statusCode: 409, message: "changed" }));
    await expect(createByOwnerHandler({ ctx, input })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mockCreateBooking).not.toHaveBeenCalled();
    await expect(createByOwnerHandler({ ctx, input })).resolves.toMatchObject({ id: 99 });
    expect(mockValidateCollective).toHaveBeenCalledWith(42, collective);
    mockCreateBooking.mockRejectedValueOnce(new Error("nexus_collective_changed"));
    await expect(createByOwnerHandler({ ctx, input })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "agenda_new_booking_collective_stale",
    });
    expect(mockCreateBooking).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingMeta: expect.objectContaining({
          skipAvailabilityCheck: false,
          skipEventLimitsCheck: false,
          isOwnerBooking: false,
          internalServiceCollective: collective,
        }),
      })
    );
  });

  it("recusa calendário coletivo mesmo com resposta de rodízio desatualizada", async () => {
    mockFindUnique.mockResolvedValue({
      ...recurringType,
      userId: null,
      teamId: 8,
      schedulingType: "COLLECTIVE",
    });
    mockGridRoundRobins.mockResolvedValue([{ teamId: 8, hosts: [{ id: 20 }] }]);
    await expect(
      createByOwnerHandler({ ctx, input: { ...recurringInput, hostId: 20 } })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mockFindSeries).not.toHaveBeenCalled();
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("rotas de rodízio autorizadas passam o responsável resolvido e mantêm a disponibilidade", async () => {
    mockFindUnique.mockResolvedValue({ id: 7, userId: null, teamId: 8, schedulingType: "ROUND_ROBIN" });
    mockGridRoundRobins.mockResolvedValue([{ teamId: 8, hosts: [{ id: 20, email: "host@example.com" }] }]);

    await expect(createByOwnerHandler({ ctx, input: { ...input, hostId: 20 } })).resolves.toEqual({
      uid: "abc",
      id: 99,
    });
    expect(mockGridRoundRobins).toHaveBeenCalledWith(ctx.user.id, input.eventTypeId);
    expect(mockCreateBooking).toHaveBeenCalledWith({
      bookingData: expect.objectContaining({
        teamMemberEmail: "host@example.com",
        routedTeamMemberIds: [20],
      }),
      bookingMeta: expect.objectContaining({
        expectedOrganizer: { id: 20, teamId: 8 },
        skipAvailabilityCheck: false,
        skipEventLimitsCheck: false,
        isOwnerBooking: false,
      }),
    });
  });

  it("recusa host fora da lista autorizada antes de consultar a série", async () => {
    mockFindUnique.mockResolvedValue({ id: 7, userId: null, teamId: 8, schedulingType: "ROUND_ROBIN" });
    mockGridRoundRobins.mockResolvedValue([{ teamId: 8, hosts: [{ id: 20 }] }]);
    await expect(createByOwnerHandler({ ctx, input: { ...input, hostId: 21 } })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    await expect(
      createByOwnerHandler({ ctx, input: { ...recurringInput, hostId: 21 } })
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(mockFindSeries).not.toHaveBeenCalled();
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("não inicia nem relê a série ainda em gravação em outra sessão", async () => {
    mockFindUnique.mockResolvedValue(recurringType);
    mockSeriesLock.mockResolvedValueOnce([{ acquired: false }]);
    await expect(createByOwnerHandler({ ctx, input: recurringInput })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "agenda_new_booking_recurrence_unverified",
    });
    expect(mockFindSeries).not.toHaveBeenCalled();
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("não inicia outra série ao repetir o mesmo pedido com outro responsável", async () => {
    mockFindUnique.mockResolvedValue({
      ...recurringType,
      userId: null,
      teamId: 8,
      schedulingType: "ROUND_ROBIN",
    });
    mockGridRoundRobins.mockResolvedValue([{ teamId: 8, hosts: [{ id: 20, timeZone: "UTC" }] }]);
    mockFindSeries.mockResolvedValue([{ id: 18, uid: "already-created", userId: 21 }]);
    await expect(
      createByOwnerHandler({ ctx, input: { ...recurringInput, hostId: 20 } })
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("cria e relê a série em nome do anfitrião autorizado e usando o fuso dele", async () => {
    mockFindUnique.mockResolvedValue({
      ...recurringType,
      userId: null,
      owner: null,
      teamId: 8,
      schedulingType: "ROUND_ROBIN",
    });
    mockGridRoundRobins.mockResolvedValue([
      { teamId: 8, hosts: [{ id: 20, email: "host@example.com", timeZone: "America/New_York" }] },
    ]);
    mockFindSeries.mockResolvedValueOnce([]).mockResolvedValue([
      { uid: "abc", id: 99, userId: 20 },
      { uid: "def", id: 100, userId: 20 },
      { uid: "ghi", id: 101, userId: 20 },
    ]);

    const request = { ...recurringInput, hostId: 20 };
    const created = await createByOwnerHandler({ ctx, input: request });
    expect(created).toMatchObject({ count: 3, seriesState: "complete" });
    expect(mockCreateBooking.mock.calls.map(([call]) => call.bookingData.start)).toEqual([
      "2026-10-30T14:00:00.000Z",
      "2026-11-06T15:00:00.000Z",
      "2026-11-13T15:00:00.000Z",
    ]);
    for (const [call] of mockCreateBooking.mock.calls) {
      expect(call.bookingData).toMatchObject({
        recurringEventId: created.seriesId,
        routedTeamMemberIds: [20],
        teamMemberEmail: "host@example.com",
        numSlotsToCheckForAvailability: 3,
        noEmail: true,
      });
      expect(call.bookingMeta).toMatchObject({
        userId: 42,
        expectedOrganizer: { id: 20, teamId: 8 },
        isOwnerBooking: false,
      });
    }
    await expect(
      createByOwnerHandler({
        ctx,
        input: { ...request, recurrence: { ...request.recurrence, reconcileOnly: true } },
      })
    ).resolves.toEqual(created);
    expect(mockFindSeries).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { recurringEventId: created.seriesId, eventTypeId: 7 } })
    );
    expect(mockCreateBooking).toHaveBeenCalledTimes(3);
  });

  it("notifyAttendee falso vira noEmail; omitido mantém o e-mail", async () => {
    mockFindUnique.mockResolvedValue({ id: 7, userId: 42 });
    await createByOwnerHandler({ ctx, input: { ...input, notifyAttendee: false } });
    expect(mockCreateBooking.mock.calls[0][0].bookingData.noEmail).toBe(true);
    await createByOwnerHandler({ ctx, input });
    expect(mockCreateBooking.mock.calls[1][0].bookingData.noEmail).toBe(false);
  });

  it("tipo de outra conta responde como inexistente e não cria nada", async () => {
    mockFindUnique.mockResolvedValue({ id: 7, userId: 1 });
    await expect(createByOwnerHandler({ ctx, input })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("em modo Nexus recusa antes de tocar no banco", async () => {
    mockUsesNexusBooking.mockReturnValue(true);
    await expect(createByOwnerHandler({ ctx, input })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("limite de taxa estourado recusa antes de criar", async () => {
    mockRateLimit.mockRejectedValue(new Error("rate_limited"));
    mockFindUnique.mockResolvedValue({ id: 7, userId: 42 });
    await expect(createByOwnerHandler({ ctx, input })).rejects.toThrow("rate_limited");
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("tipo que não existe responde NOT_FOUND", async () => {
    mockFindUnique.mockResolvedValue(null);
    await expect(createByOwnerHandler({ ctx, input })).rejects.toBeInstanceOf(TRPCError);
  });

  it("telefone e observação vazios ficam fora das respostas", async () => {
    mockFindUnique.mockResolvedValue({ id: 7, userId: 42 });
    await createByOwnerHandler({
      ctx,
      input: { ...input, attendee: { name: "Ana", email: "ana@example.com" }, notes: undefined },
    });
    const responses = mockCreateBooking.mock.calls[0][0].bookingData.responses;
    expect(responses).not.toHaveProperty("attendeePhoneNumber");
    expect(responses).not.toHaveProperty("notes");
  });

  it("expande a série no fuso do organizador e encaminha todas as datas para conferência antes da primeira gravação", async () => {
    mockFindUnique.mockResolvedValue(recurringType);
    mockFindSeries.mockResolvedValueOnce([]).mockResolvedValue([
      { uid: "abc", id: 99 },
      { uid: "def", id: 100 },
      { uid: "ghi", id: 101 },
    ]);
    await expect(createByOwnerHandler({ ctx, input: recurringInput })).resolves.toMatchObject({
      uid: "abc",
      id: 99,
      count: 3,
      seriesState: "complete",
    });
    const calls = mockCreateBooking.mock.calls.map(([call]) => call);
    expect(calls.map((call) => call.bookingData.start)).toEqual([
      "2026-10-30T14:00:00.000Z",
      "2026-11-06T15:00:00.000Z",
      "2026-11-13T15:00:00.000Z",
    ]);
    expect(calls[1].bookingData.end).toBe("2026-11-06T15:30:00.000Z");
    expect(calls[0].bookingData.allRecurringDates).toHaveLength(3);
    expect(calls[0].bookingData.numSlotsToCheckForAvailability).toBe(3);
    expect(calls[0].bookingMeta.skipAvailabilityCheck).toBeUndefined();
    expect(calls[0].bookingMeta.isOwnerBooking).toBe(true);
    expect(new Set(calls.map((call) => call.bookingData.recurringEventId)).size).toBe(1);
    expect(calls.map((call) => call.bookingData.noEmail)).toEqual([true, true, true]);
  });

  it("em conflito na conferência, não encaminha nenhuma ocorrência posterior", async () => {
    mockFindUnique.mockResolvedValue(recurringType);
    mockCreateBooking.mockRejectedValueOnce(
      new HttpError({ statusCode: 409, message: "agenda_new_booking_recurrence_conflict" })
    );
    await expect(createByOwnerHandler({ ctx, input: recurringInput })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(mockCreateBooking).toHaveBeenCalledTimes(1);
  });

  it("uma falha após a primeira ocorrência confirma o parcial e a mesma tentativa só relê", async () => {
    mockFindUnique.mockResolvedValue(recurringType);
    mockFindSeries.mockResolvedValueOnce([]).mockResolvedValue([{ uid: "abc", id: 99 }]);
    mockCreateBooking
      .mockResolvedValueOnce({ uid: "abc", id: 99 })
      .mockRejectedValueOnce(new Error("timeout"));
    const first = await createByOwnerHandler({ ctx, input: recurringInput });
    expect(first).toMatchObject({
      uid: "abc",
      count: 1,
      seriesState: "partial",
      seriesId: expect.any(String),
    });
    await expect(createByOwnerHandler({ ctx, input: recurringInput })).resolves.toEqual(first);
    await expect(
      createByOwnerHandler({
        ctx,
        input: { ...recurringInput, recurrence: { ...recurringInput.recurrence, reconcileOnly: true } },
      })
    ).resolves.toEqual(first);
    expect(mockFindSeries.mock.calls[0][0].where).toEqual({
      recurringEventId: "seriesId" in first ? first.seriesId : undefined,
      eventTypeId: 7,
      userId: 42,
    });
    expect(mockCreateBooking).toHaveBeenCalledTimes(2);
  });

  it("conferência sem registros devolve estado indeterminado sem iniciar uma série", async () => {
    mockFindUnique.mockResolvedValue(recurringType);
    await expect(
      createByOwnerHandler({
        ctx,
        input: { ...recurringInput, recurrence: { ...recurringInput.recurrence, reconcileOnly: true } },
      })
    ).resolves.toMatchObject({ count: 0, seriesState: "unverified" });
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });

  it("recusa série incompatível antes de chegar ao motor de reservas", async () => {
    mockFindUnique.mockResolvedValue({ ...recurringType, teamId: 8, schedulingType: "ROUND_ROBIN" });
    mockGridRoundRobins.mockResolvedValue([{ teamId: 8, hosts: [] }]);
    await expect(createByOwnerHandler({ ctx, input: recurringInput })).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    mockFindUnique.mockResolvedValue({ ...recurringType, metadata: { nexusServiceId: "svc" } });
    await expect(createByOwnerHandler({ ctx, input: recurringInput })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    mockFindUnique.mockResolvedValue(recurringType);
    await expect(
      createByOwnerHandler({
        ctx,
        input: { ...recurringInput, recurrence: { ...recurringInput.recurrence, count: 4 } },
      })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(mockCreateBooking).not.toHaveBeenCalled();
  });
});

describe("ZCreateByOwnerInputSchema", () => {
  it("recusa fim antes do início", () => {
    const parsed = ZCreateByOwnerInputSchema.safeParse({ ...input, end: "2026-10-14T15:00:00.000Z" });
    expect(parsed.success).toBe(false);
  });

  it("recusa telefone fora do E.164", () => {
    const parsed = ZCreateByOwnerInputSchema.safeParse({
      ...input,
      attendee: { ...input.attendee, phoneNumber: "11 99999-8888" },
    });
    expect(parsed.success).toBe(false);
  });

  it("aceita sem telefone e sem observação", () => {
    const parsed = ZCreateByOwnerInputSchema.safeParse({
      ...input,
      attendee: { name: "Ana", email: "ana@example.com" },
      notes: undefined,
    });
    expect(parsed.success).toBe(true);
  });
});
