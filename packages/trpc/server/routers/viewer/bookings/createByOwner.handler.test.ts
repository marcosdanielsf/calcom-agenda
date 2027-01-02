import { HttpError } from "@calcom/lib/http-error";
import { Frequency } from "@calcom/prisma/zod-utils";
import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { changeByOwnerHandler, ownerNoteHandler } from "./changeByOwner.handler";
import { changeByOwnerInput } from "./changeByOwner.schema";
import { createByOwnerHandler, NEXUS_OWNER_BOOKING_ORIGIN } from "./createByOwner.handler";
import { ZCreateByOwnerInputSchema } from "./createByOwner.schema";

const mockFindUnique = vi.fn();
const mockSelected = vi.fn();
const mockArchive = vi.fn();
const mockRename = vi.fn();
const mockCancel = vi.fn();
const mockSync = vi.fn();
vi.mock("@calcom/features/bookings/lib/handleCancelBooking", () => ({
  default: (...args: unknown[]) => mockCancel(...args),
}));
vi.mock("./addGuests.handler", () => ({
  getBooking: async () => ({ userId: 42, title: "Alterado", status: "ACCEPTED", attendees: [] }),
  getOrganizerData: vi.fn(),
  prepareAttendeesList: vi.fn(),
  buildCalendarEvent: async () => ({ description: "Private attendee answer" }),
  updateCalendarEvent: (...args: unknown[]) => mockSync(...args),
}));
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
    booking: {
      findMany: (...args: unknown[]) => mockFindSeries(...args),
      findFirst: (...args: unknown[]) => mockSelected(...args),
      updateMany: (...args: unknown[]) => mockRename(...args),
    },
    $executeRaw: (...args: unknown[]) => mockArchive(...args),
    $queryRaw: async () => [{ ready: true }],
    $transaction: (run: (tx: unknown) => unknown) =>
      run({
        booking: { updateMany: (...args: unknown[]) => mockRename(...args) },
        bookingInternalNote: { deleteMany: async () => ({}), create: async () => ({}) },
      }),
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

describe("changeByOwnerHandler", () => {
  const owner = { id: 42, email: "owner@example.test" };
  const row = {
    uid: "selected",
    userId: 42,
    id: 101,
    recurringEventId: "series",
    eventTypeId: 1,
    status: "ACCEPTED",
    startTime: new Date("2099-05-01T12:00Z"),
    payment: [],
    eventType: {},
  };
  const remove = { uid: row.uid, scope: "one", action: "remove", cancel: true, version: null } as const;
  beforeEach(() => {
    vi.clearAllMocks();
    mockSeriesLock.mockResolvedValue([{ acquired: true }]);
    mockSelected.mockResolvedValue(row);
    mockFindSeries.mockResolvedValue([row]);
    mockCancel.mockResolvedValue({ success: true });
    mockArchive.mockResolvedValue(1);
    mockRename.mockResolvedValue({ count: 1 });
  });
  it("requires an explicit scope and refuses a different owner or status before cancellation", async () => {
    expect(changeByOwnerInput.safeParse({ ...remove, scope: undefined }).success).toBe(false);
    expect(changeByOwnerInput.safeParse({ ...remove, seriesId: "other" }).success).toBe(false);
    mockSelected.mockResolvedValueOnce(null);
    await expect(changeByOwnerHandler(owner, remove)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mockSelected.mock.calls[0][0].where).toEqual({ uid: row.uid, userId: owner.id });
    await expect(changeByOwnerHandler(owner, { ...remove, cancel: false })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(mockCancel).not.toHaveBeenCalled();
    expect(mockArchive).not.toHaveBeenCalled();
  });
  it("archives a cancelled booking without sending another cancellation", async () => {
    const cancelled = { ...row, status: "CANCELLED" };
    mockSelected.mockResolvedValueOnce(cancelled);
    mockFindSeries.mockResolvedValueOnce([cancelled]);
    expect(await changeByOwnerHandler(owner, { ...remove, cancel: false })).toMatchObject({
      completed: 1,
      uncertain: false,
    });
    expect(mockCancel).not.toHaveBeenCalled();
    expect(mockArchive).toHaveBeenCalledTimes(1);
    expect(mockFindSeries.mock.calls[0][0].where).toMatchObject({
      uid: row.uid,
      userId: owner.id,
      status: "CANCELLED",
    });
  });
  it("rejects a stale version and a second concurrent writer before any effects", async () => {
    await expect(
      changeByOwnerHandler(owner, { ...remove, version: "2030-01-01T00:00:00.000Z" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    mockSeriesLock.mockResolvedValueOnce([{ acquired: false }]);
    await expect(changeByOwnerHandler(owner, remove)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mockCancel).not.toHaveBeenCalled();
    expect(mockArchive).not.toHaveBeenCalled();
  });
  it("limits subsequent bookings to the same owner and stops on an uncertain cancellation", async () => {
    mockFindSeries.mockResolvedValueOnce([
      row,
      { ...row, id: 102, uid: "next" },
      { ...row, id: 103, uid: "third" },
    ]);
    mockCancel.mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new Error("timeout"));
    expect(await changeByOwnerHandler(owner, { ...remove, scope: "following" })).toEqual({
      completed: 1,
      total: 3,
      uncertain: true,
      cancelledOnly: false,
    });
    expect(mockFindSeries.mock.calls[0][0].where).toMatchObject({
      userId: 42,
      eventTypeId: 1,
      recurringEventId: "series",
      startTime: { gte: row.startTime },
    });
    expect(mockCancel).toHaveBeenCalledTimes(2);
    expect(mockCancel.mock.calls[0][0]).toMatchObject({
      userId: 42,
      ownerGuard: { eventTypeId: 1, recurringEventId: "series" },
    });
    expect(mockArchive).toHaveBeenCalledTimes(1);
  });
  it("edits all upcoming titles with a version check and synchronizes the calendar", async () => {
    expect(
      await changeByOwnerHandler(owner, {
        uid: row.uid,
        action: "edit",
        scope: "all",
        title: "Alterado",
        version: null,
      })
    ).toMatchObject({ completed: 1, uncertain: false });
    expect(mockFindSeries.mock.calls[0][0].where).toMatchObject({ startTime: { gt: expect.any(Date) } });
    expect(mockRename.mock.calls[0][0].where).toMatchObject({
      id: 101,
      userId: owner.id,
      status: "ACCEPTED",
    });
    expect(mockSync).toHaveBeenCalledTimes(1);
    expect(mockSync.mock.calls[0][1].description).toBe("");
    expect(mockSync.mock.calls[0][2]).toBe(true);
  });
  it("hides the internal note from anyone but the organizer", async () => {
    mockSelected.mockResolvedValueOnce(null);
    await expect(ownerNoteHandler({ id: 7 }, { uid: row.uid })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mockSelected.mock.calls[0][0].where).toEqual({ uid: row.uid, userId: 7 });
  });
  it("refuses a title change on a past appointment", async () => {
    const past = { ...row, startTime: new Date("2020-05-01T12:00Z") };
    mockSelected.mockResolvedValueOnce(past);
    mockFindSeries.mockResolvedValueOnce([past]);
    await expect(
      changeByOwnerHandler(owner, { uid: row.uid, action: "edit", scope: "one", title: "X", version: null })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(mockRename).not.toHaveBeenCalled();
  });
  it("refuses a whole series if an occurrence requires payment handling", async () => {
    mockFindSeries.mockResolvedValueOnce([row, { ...row, id: 102, paid: true }]);
    await expect(changeByOwnerHandler(owner, { ...remove, scope: "all" })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(mockCancel).not.toHaveBeenCalled();
  });
});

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
    mockCreateBooking.mockRejectedValueOnce(new Error("fixed_hosts_unavailable_for_booking"));
    await expect(createByOwnerHandler({ ctx, input })).rejects.toMatchObject({
      code: "CONFLICT",
      message: "agenda_new_booking_collective_busy",
    });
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
