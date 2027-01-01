// @vitest-environment node
// Ligacao real da agenda da IA com o servico de reserva: marcas de horario personalizado, titulo, convidados e a
// conferencia de ocupacao do dono. Prisma e servicos entram como dubles; o que se prova aqui e o que sai de cada chamada.
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createBookingMock = vi.fn(async (_input: unknown) => ({ uid: "uid-criado-1" }));
const getBusyTimesMock = vi.fn();
const findOwnerMock = vi.fn();
const findVerificationMock = vi.fn();
const eventTypeFind = vi.fn();
const oooFind = vi.fn();
const bookingFind = vi.fn();
const bookingList = vi.fn();
const bookingUpdate = vi.fn();
const confirmationFind = vi.fn();
const confirmationUpdate = vi.fn();
const webhookFind = vi.fn();
const taskCreate = vi.fn();
const transaction = vi.fn();
const sendGeneric = vi.fn();
const createCalendarEvent = vi.fn();
const deleteCalendarEvent = vi.fn();
const sendScheduledEmailsAndSMS = vi.fn();
const getWebhooks = vi.fn();
const scheduleTrigger = vi.fn();
const sendOrSchedulePayload = vi.fn();
const scheduleNoShowTriggers = vi.fn();
const bookerUrl = "https://agenda.example.test";
const meetingUrl = "https://meet.google.com/syn-thet-ics";
const meetLocation = "integrations:google:meet";
const calendarReference = { type: "google_calendar", uid: "calendar-event-1" };

vi.mock("@calcom/features/bookings/lib/EventManager", () => ({
  default: class {
    create = createCalendarEvent;
    deleteEventsAndMeetings = deleteCalendarEvent;
  },
}));
vi.mock("@calcom/features/CalendarEventBuilder", () => ({
  CalendarEventBuilder: {
    fromBooking: async (booking: { uid: string; location: string }) => ({
      build: () => ({ uid: booking.uid, location: booking.location, bookerUrl }),
    }),
  },
}));
vi.mock("@calcom/features/bookings/repositories/BookingRepository", () => ({
  selectStatementToGetBookingForCalEventBuilder: { uid: true, location: true },
}));
vi.mock("@calcom/app-store/delegationCredential", () => ({
  getUsersCredentialsIncludeServiceAccountKey: async () => [],
}));
vi.mock("@calcom/features/bookings/lib/getAllCredentialsForUsersOnEvent/getAllCredentials", () => ({
  getAllCredentialsIncludeServiceAccountKey: async () => [],
}));
vi.mock("@calcom/features/bookings/lib/handleNewBooking/scheduleNoShowTriggers", () => ({
  scheduleNoShowTriggers: (...args: unknown[]) => scheduleNoShowTriggers(...args),
}));
vi.mock("@calcom/emails/email-manager", () => ({
  sendScheduledEmailsAndSMS: (...args: unknown[]) => sendScheduledEmailsAndSMS(...args),
}));
vi.mock("@calcom/features/webhooks/lib/getWebhooks", () => ({
  default: (...args: unknown[]) => getWebhooks(...args),
}));
vi.mock("@calcom/features/webhooks/lib/scheduleTrigger", () => ({
  scheduleTrigger: (...args: unknown[]) => scheduleTrigger(...args),
}));
vi.mock("@calcom/features/webhooks/lib/sendOrSchedulePayload", () => ({
  default: (...args: unknown[]) => sendOrSchedulePayload(...args),
}));

vi.mock("@calcom/prisma", () => ({
  default: {
    eventType: { findUnique: (i: unknown) => eventTypeFind(i) },
    outOfOfficeEntry: { findFirst: (i: unknown) => oooFind(i) },
    booking: { findMany: (input: unknown) => bookingList(input) },
    webhook: { findFirst: (input: unknown) => webhookFind(input) },
    $transaction: (callback: unknown) => transaction(callback),
  },
}));
vi.mock("@calcom/prisma/client", () => ({
  Prisma: { TransactionIsolationLevel: { Serializable: "Serializable", ReadCommitted: "ReadCommitted" } },
}));
vi.mock("@calcom/prisma/enums", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@calcom/prisma/enums")>()),
  CreationSource: { WEBAPP: "WEBAPP" },
}));
vi.mock("@calcom/features/bookings/di/RegularBookingService.container", () => ({
  getRegularBookingService: () => ({ createBooking: createBookingMock }),
}));
vi.mock("@calcom/features/di/containers/BusyTimes", () => ({
  getBusyTimesService: () => ({ getBusyTimes: getBusyTimesMock }),
}));
vi.mock("@calcom/features/availability/lib/findUsersForAvailabilityCheck", () => ({
  findUsersForAvailabilityCheck: findOwnerMock,
}));
vi.mock("@calcom/features/users/repositories/UserRepository", () => ({
  UserRepository: class {
    findManyByEmailsWithEmailVerificationSettings = findVerificationMock;
  },
}));
vi.mock("./teamEventTypes", () => ({
  webhookFor: () => ({
    subscriberUrl: "https://agenda.example.test/webhook?tenant=synthetic",
    secret: "fixture",
  }),
  NexusTeamWebhookUnconfiguredError: class extends Error {},
}));
vi.mock("@calcom/features/webhooks/lib/sendPayload", () => ({
  default: vi.fn(),
  sendGenericWebhookPayload: (input: unknown) => sendGeneric(input),
}));
vi.mock("./provision", () => ({ resolveNexusUser: vi.fn() }));
vi.mock("@calcom/features/tasker/task-processor", () => ({ TaskProcessor: class {} }));

import process from "node:process";
import { sendWebhook } from "@calcom/features/tasker/tasks/sendWebook";
import { createAgendaIaDeps } from "./agendaIaDeps";

const base = {
  ownerId: 7,
  eventTypeId: 11,
  start: "2026-11-04T14:00:00.000Z",
  timeZone: "America/Sao_Paulo",
  name: "Ana",
  email: "ana@example.com",
};
const sentBooking = () =>
  createBookingMock.mock.calls[0][0] as {
    bookingData: Record<string, unknown> & { responses: Record<string, unknown> };
    bookingMeta: Record<string, unknown>;
  };

describe("createAgendaIaDeps", () => {
  beforeEach(() => {
    for (const m of [
      createBookingMock,
      getBusyTimesMock,
      findOwnerMock,
      findVerificationMock,
      eventTypeFind,
      oooFind,
    ])
      m.mockReset();
    createBookingMock.mockResolvedValue({ uid: "uid-criado-1" });
    delete process.env.BLACKLISTED_GUEST_EMAILS;
  });

  it("reserva padrao: nenhuma marca de horario personalizado, titulo ou convidado", async () => {
    await createAgendaIaDeps().createBooking(base);
    expect(sentBooking().bookingMeta).toEqual({ userId: 7, hostname: "" });
    expect(sentBooking().bookingData.end).toBeUndefined();
    expect(sentBooking().bookingData.responses.guests).toEqual([]);
  });

  it("nao confirmado chega como sinal interno, nao como metadata do visitante", async () => {
    await createAgendaIaDeps().createBooking({ ...base, status: "unconfirmed" });
    expect(sentBooking().bookingMeta.forceUnconfirmed).toBe(true);
    expect(sentBooking().bookingData.metadata).toEqual({ nexusOrigin: "agenda_ia" });
  });

  it("so ter `end` nao liga as marcas: elas dependem de `relaxed`", async () => {
    await createAgendaIaDeps().createBooking({ ...base, end: "2026-11-04T14:30:00.000Z" });
    expect(sentBooking().bookingMeta).toEqual({ userId: 7, hostname: "" });
  });

  it("relaxada: liga as duas marcas, leva o fim, o titulo e os convidados", async () => {
    await createAgendaIaDeps().createBooking({
      ...base,
      end: "2026-11-04T15:15:00.000Z",
      relaxed: true,
      title: "Reuniao x",
      guests: ["b@example.com"],
    });
    expect(sentBooking().bookingMeta).toEqual({
      userId: 7,
      hostname: "",
      allowCustomLength: true,
      skipAvailabilityCheck: true,
      customTitle: "Reuniao x",
    });
    expect(sentBooking().bookingData.end).toBe("2026-11-04T15:15:00.000Z");
    expect(sentBooking().bookingData.responses.guests).toEqual(["b@example.com"]);
    // a marca que faz o remarcar manter a duracao e gravada pelo servidor, so na reserva relaxada
    expect(sentBooking().bookingData.metadata).toEqual({ nexusOrigin: "agenda_ia", nexusCustomEnd: "true" });
  });

  it("reserva comum nao grava a marca de horario personalizado", async () => {
    await createAgendaIaDeps().createBooking(base);
    expect(sentBooking().bookingData.metadata).toEqual({ nexusOrigin: "agenda_ia" });
  });

  it("ocupacao do dono: usa o servico de horarios ocupados com credenciais, agendas, intervalos e falha que lanca", async () => {
    eventTypeFind.mockResolvedValue({ beforeEventBuffer: 10, afterEventBuffer: 5, seatsPerTimeSlot: null });
    oooFind.mockResolvedValue(null);
    findOwnerMock.mockResolvedValue({
      email: "dono@example.com",
      username: "dono",
      credentials: [{ id: 1 }],
      userLevelSelectedCalendars: [{ id: "cal" }],
    });
    getBusyTimesMock.mockResolvedValue([]);
    const start = new Date("2026-11-04T14:00:00.000Z");
    const end = new Date("2026-11-04T15:00:00.000Z");
    expect(
      await createAgendaIaDeps().ownerBusy({ ownerId: 7, eventTypeId: 11, start, end, excludeUid: "u1" })
    ).toBe("free");
    expect(getBusyTimesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 7,
        userEmail: "dono@example.com",
        credentials: [{ id: 1 }],
        selectedCalendars: [{ id: "cal" }],
        beforeEventBuffer: 10,
        afterEventBuffer: 5,
        rescheduleUid: "u1",
        duration: 60,
        bypassBusyCalendarTimes: false,
        silentlyHandleCalendarFailures: false,
      })
    );
  });

  it("ocupacao do dono: tipo com calendarios proprios confere os do tipo, nao os do usuario", async () => {
    eventTypeFind.mockResolvedValue({
      beforeEventBuffer: 0,
      afterEventBuffer: 0,
      seatsPerTimeSlot: null,
      useEventLevelSelectedCalendars: true,
    });
    oooFind.mockResolvedValue(null);
    findOwnerMock.mockResolvedValue({
      email: "dono@example.com",
      username: "dono",
      credentials: [{ id: 1 }],
      userLevelSelectedCalendars: [{ externalId: "usuario", eventTypeId: null }],
      allSelectedCalendars: [
        { externalId: "usuario", eventTypeId: null },
        { externalId: "tipo", eventTypeId: 11 },
        { externalId: "outro", eventTypeId: 12 },
      ],
    });
    getBusyTimesMock.mockResolvedValue([]);
    await createAgendaIaDeps().ownerBusy({
      ownerId: 7,
      eventTypeId: 11,
      start: new Date("2026-11-04T14:00:00.000Z"),
      end: new Date("2026-11-04T15:00:00.000Z"),
    });
    expect(getBusyTimesMock.mock.calls[0][0].selectedCalendars).toEqual([
      { externalId: "tipo", eventTypeId: 11 },
    ]);
  });

  it("ocupacao do dono: sobreposicao parcial ocupa, encostar no limite nao, ausencia recusa, agenda externa fora do ar lanca", async () => {
    eventTypeFind.mockResolvedValue({ beforeEventBuffer: 0, afterEventBuffer: 0, seatsPerTimeSlot: null });
    oooFind.mockResolvedValue(null);
    findOwnerMock.mockResolvedValue({
      email: "dono@example.com",
      username: "dono",
      credentials: [],
      userLevelSelectedCalendars: [],
    });
    const deps = createAgendaIaDeps();
    const start = new Date("2026-11-04T14:00:00.000Z");
    const end = new Date("2026-11-04T15:00:00.000Z");
    getBusyTimesMock.mockResolvedValue([
      { start: new Date("2026-11-04T14:45:00.000Z"), end: new Date("2026-11-04T15:30:00.000Z") },
    ]);
    expect(await deps.ownerBusy({ ownerId: 7, eventTypeId: 11, start, end })).toBe("busy");
    getBusyTimesMock.mockResolvedValue([
      { start: new Date("2026-11-04T15:00:00.000Z"), end: new Date("2026-11-04T16:00:00.000Z") },
    ]);
    expect(await deps.ownerBusy({ ownerId: 7, eventTypeId: 11, start, end })).toBe("free");
    oooFind.mockResolvedValue({ id: 3 });
    expect(await deps.ownerBusy({ ownerId: 7, eventTypeId: 11, start, end })).toBe("out_of_office");
    oooFind.mockResolvedValue(null);
    getBusyTimesMock.mockRejectedValue(new Error("Failed to fetch busy calendar times"));
    await expect(deps.ownerBusy({ ownerId: 7, eventTypeId: 11, start, end })).rejects.toThrow();
  });

  it("tipo: convidados desligados e o lock so para individual mapeado do proprio dono", async () => {
    const row = {
      userId: 7,
      teamId: null,
      parentId: null,
      schedulingType: null,
      seatsPerTimeSlot: null,
      metadata: { nexusServiceId: "consulta" },
      bookingLimits: null,
      durationLimits: {},
      restrictionScheduleId: null,
      disableGuests: true,
      owner: { email: "dono@example.com" },
    };
    eventTypeFind.mockResolvedValue(row);
    const deps = createAgendaIaDeps();
    expect(await deps.eventTypePolicy(11, 7)).toEqual({
      disableGuests: true,
      ownerEmail: "dono@example.com",
      lockable: true,
    });
    expect((await deps.eventTypePolicy(11, 8))?.lockable).toBe(false);
    eventTypeFind.mockResolvedValue({ ...row, metadata: {} });
    expect((await deps.eventTypePolicy(11, 7))?.lockable).toBe(false);
    eventTypeFind.mockResolvedValue({ ...row, seatsPerTimeSlot: 4 });
    expect((await deps.eventTypePolicy(11, 7))?.lockable).toBe(false);
    // limites e restricao so sao conferidos no caminho padrao: com qualquer um, horario personalizado e recusado
    for (const rule of [
      { bookingLimits: { PER_DAY: 3 } },
      { durationLimits: { PER_WEEK: 120 } },
      { restrictionScheduleId: 5 },
      { parentId: 9 },
    ]) {
      eventTypeFind.mockResolvedValue({ ...row, ...rule });
      expect((await deps.eventTypePolicy(11, 7))?.lockable).toBe(false);
    }
    eventTypeFind.mockResolvedValue(null);
    expect(await deps.eventTypePolicy(11, 7)).toBeNull();
  });

  it("convidado descartado: lista de bloqueio (com +etiqueta) e conta que exige verificacao", async () => {
    process.env.BLACKLISTED_GUEST_EMAILS = "Bloq@example.com, outro@example.com";
    findVerificationMock.mockResolvedValue([
      { email: "ver@example.com", matchedEmail: "ver@example.com", requiresBookerEmailVerification: true },
      { email: "ok@example.com", matchedEmail: "ok@example.com", requiresBookerEmailVerification: false },
    ]);
    const dropped = await createAgendaIaDeps().droppedGuests([
      "bloq+x@example.com",
      "VER@example.com",
      "ok@example.com",
      "livre@example.com",
    ]);
    expect(dropped).toEqual(["bloq+x@example.com", "VER@example.com"]);
  });
});

describe("decisão interna de compromisso", () => {
  const scope = { tenantId: "tenant", workspaceKey: "workspace" };
  const now = new Date("2026-12-30T13:00:00Z");
  const decision = { ownerId: 7, uid: "appointment-1", decision: "confirm" as const, now };
  const lock = vi.fn();
  const attendee = { name: "Ana", email: "ana@example.test", phoneNumber: "+551100000000", timeZone: "UTC" };
  const pending = {
    id: 12,
    updatedAt: now,
    uid: decision.uid,
    status: "PENDING",
    title: "Consulta",
    description: null,
    location: meetLocation,
    startTime: new Date("2026-12-31T13:00:00Z"),
    endTime: new Date("2026-12-31T13:30:00Z"),
    recurringEventId: null,
    rescheduled: false,
    paid: false,
    payment: [],
    eventTypeId: 11,
    eventType: {
      userId: 7,
      teamId: null,
      parentId: null,
      schedulingType: null,
      seatsPerTimeSlot: null,
      price: 0,
      metadata: null,
    },
    metadata: { nexusRequestedByOperator: "true" },
    attendees: [attendee],
    user: { name: "Dono" },
  };
  const subscription = {
    id: "hook-id",
    subscriberUrl: "https://agenda.example.test/webhook?tenant=synthetic",
    appId: null,
    payloadTemplate: null,
    version: "2021-10-20",
  };

  beforeEach(() => {
    vi.stubEnv("NEXUS_AGENDA_DECISIONS_ENABLED", "1");
    vi.stubEnv("CRON_SECRET", "test-only");
    for (const mock of [
      bookingFind,
      bookingList,
      bookingUpdate,
      confirmationFind,
      confirmationUpdate,
      createCalendarEvent,
      deleteCalendarEvent,
      sendScheduledEmailsAndSMS,
      getWebhooks,
      scheduleTrigger,
      sendOrSchedulePayload,
      scheduleNoShowTriggers,
      webhookFind,
      taskCreate,
      transaction,
      sendGeneric,
    ])
      mock.mockReset();
    lock.mockReset();
    findOwnerMock.mockReset().mockResolvedValue({
      email: "organizer@example.test",
      credentials: [],
      allSelectedCalendars: [],
      userLevelSelectedCalendars: [],
    });
    eventTypeFind.mockReset().mockResolvedValue({ beforeEventBuffer: 0, afterEventBuffer: 0 });
    oooFind.mockReset().mockResolvedValue(null);
    getBusyTimesMock.mockReset().mockResolvedValue([]);
    bookingFind.mockResolvedValue(pending);
    bookingList.mockResolvedValue([pending]);
    bookingUpdate.mockResolvedValue({ count: 1 });
    confirmationFind.mockResolvedValue({
      ...pending,
      status: "ACCEPTED",
      metadata: { ...pending.metadata, nexusOperatorDecision: "confirm" },
    });
    createCalendarEvent.mockResolvedValue({
      results: [{ success: true, type: "google_calendar", createdEvent: { hangoutLink: meetingUrl } }],
      referencesToCreate: [calendarReference],
    });
    webhookFind.mockResolvedValue(subscription);
    transaction.mockImplementation((callback) =>
      callback({
        $queryRaw: lock,
        booking: {
          findFirst: bookingFind,
          findUnique: confirmationFind,
          updateMany: bookingUpdate,
          update: confirmationUpdate,
        },
        webhook: { findFirst: webhookFind },
        task: { create: taskCreate },
      })
    );
  });

  it.each([
    ["confirm", "ACCEPTED", "BOOKING_CREATED"],
    ["reject", "REJECTED", "BOOKING_REJECTED"],
  ] as const)("grava decisão %s e a tarefa ao mesmo tempo", async (operation, status, triggerEvent) => {
    await expect(
      createAgendaIaDeps(scope).decideBooking({ ...decision, decision: operation })
    ).resolves.toEqual({
      uid: decision.uid,
      status: status.toLowerCase(),
    });
    expect(bookingFind).toHaveBeenCalledWith(
      expect.objectContaining({ where: { uid: decision.uid, userId: 7 } })
    );
    expect(bookingUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: "PENDING",
          updatedAt: now,
          metadata: { equals: pending.metadata },
          paid: false,
          payment: { none: {} },
        }),
        data: { status, metadata: { nexusRequestedByOperator: "true", nexusOperatorDecision: operation } },
      })
    );
    const task = taskCreate.mock.calls[0][0].data;
    expect(task).toMatchObject({
      type: "sendWebhook",
      referenceUid: "agenda-operator-decision:appointment-1",
    });
    expect(JSON.parse(task.payload)).toMatchObject({
      webhookId: subscription.id,
      secretKey: null,
      triggerEvent,
      data: { uid: decision.uid, attendees: [attendee], metadata: { nexusRequestedByOperator: "true" } },
    });
    expect(sendGeneric).not.toHaveBeenCalled();
    if (operation === "confirm") {
      expect(lock.mock.calls[0][0].join("")).toContain("pg_advisory_xact_lock(19590530, ");
      expect(lock.mock.calls[0][1]).toBe(decision.ownerId);
      expect(lock.mock.invocationCallOrder[0]).toBeLessThan(bookingFind.mock.invocationCallOrder[0]);
      expect(getBusyTimesMock).toHaveBeenCalledWith(
        expect.objectContaining({
          rescheduleUid: decision.uid,
          silentlyHandleCalendarFailures: false,
          bypassBusyCalendarTimes: false,
        })
      );
    } else {
      expect(lock).not.toHaveBeenCalled();
      expect(getBusyTimesMock).not.toHaveBeenCalled();
    }
  });

  it("confirmação reavalia a ocupação e falha sem alterar a pendência", async () => {
    const deps = createAgendaIaDeps(scope);
    getBusyTimesMock.mockResolvedValueOnce([{ start: pending.startTime, end: pending.endTime }]);
    await expect(deps.decideBooking(decision)).rejects.toMatchObject({
      message: "slot_unavailable",
      status: 409,
    });
    oooFind.mockResolvedValueOnce({ id: 1 });
    await expect(deps.decideBooking(decision)).rejects.toMatchObject({
      message: "owner_unavailable",
      status: 409,
    });
    getBusyTimesMock.mockRejectedValueOnce(new Error("external timeout"));
    await expect(deps.decideBooking(decision)).rejects.toMatchObject({
      message: "calendar_unavailable",
      status: 503,
    });
    expect(bookingUpdate).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it("confirma com evento de calendário, links completos e somente o webhook da subconta", async () => {
    bookingFind.mockResolvedValueOnce({ ...pending, fromReschedule: "appointment-previous" });
    await expect(createAgendaIaDeps(scope).decideBooking(decision)).resolves.toEqual({
      uid: decision.uid,
      status: "accepted",
    });
    expect(createCalendarEvent).toHaveBeenCalledTimes(1);
    expect(createCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({ uid: decision.uid, location: meetLocation, bookerUrl }),
      { skipCalendarEvent: false }
    );
    expect(bookingUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      createCalendarEvent.mock.invocationCallOrder[0]
    );
    expect(confirmationUpdate).toHaveBeenCalledWith({
      where: { id: pending.id },
      data: {
        status: "ACCEPTED",
        references: { create: [calendarReference] },
        metadata: {
          ...pending.metadata,
          nexusOperatorDecision: "confirm",
          nexusConfirmationAttempt: expect.any(String),
          videoCallUrl: meetingUrl,
        },
      },
    });
    expect(JSON.parse(taskCreate.mock.calls[0][0].data.payload).data).toMatchObject({
      bookerUrl,
      location: meetingUrl,
      rescheduleUid: "appointment-previous",
      metadata: {
        nexusRequestedByOperator: "true",
        videoCallUrl: meetingUrl,
      },
    });
    expect(sendScheduledEmailsAndSMS).not.toHaveBeenCalled();
    expect(getWebhooks).not.toHaveBeenCalled();
    expect(scheduleTrigger).not.toHaveBeenCalled();
    expect(sendOrSchedulePayload).not.toHaveBeenCalled();
    expect(scheduleNoShowTriggers).not.toHaveBeenCalled();
    expect(taskCreate).toHaveBeenCalledTimes(1);
  });

  it("reverte evento externo quando a confirmação não consegue gravar a tarefa", async () => {
    taskCreate.mockRejectedValueOnce(new Error("task store unavailable"));
    await expect(createAgendaIaDeps(scope).decideBooking(decision)).rejects.toThrow("task store unavailable");
    expect(deleteCalendarEvent).toHaveBeenCalledWith({
      event: expect.objectContaining({ uid: decision.uid }),
      bookingReferences: [calendarReference],
      verifyDeletion: true,
    });
    expect(sendScheduledEmailsAndSMS).not.toHaveBeenCalled();
    expect(getWebhooks).not.toHaveBeenCalled();
  });

  it.each([
    "rollback",
    "committed",
    "concurrent",
    "shared",
  ] as const)("reconcilia falha após a escrita: %s", async (scenario) => {
    const run = transaction.getMockImplementation();
    if (!run) throw new Error("Missing transaction fixture");
    transaction.mockImplementationOnce(async (callback) => {
      await run(callback);
      const metadata = confirmationUpdate.mock.calls[0][0].data.metadata;
      bookingFind.mockResolvedValueOnce({
        ...pending,
        status: scenario === "rollback" ? "PENDING" : "ACCEPTED",
        references:
          scenario === "rollback" ? [] : [scenario === "concurrent" ? { uid: "new" } : calendarReference],
        metadata:
          scenario === "rollback"
            ? pending.metadata
            : scenario === "committed"
              ? metadata
              : { ...metadata, nexusConfirmationAttempt: "other" },
      });
      throw new Error("commit acknowledgement lost");
    });
    const confirmation = createAgendaIaDeps(scope).decideBooking(decision);
    if (scenario === "committed") {
      await expect(confirmation).resolves.toEqual({ uid: decision.uid, status: "accepted" });
      expect(deleteCalendarEvent).not.toHaveBeenCalled();
    } else if (scenario === "shared") {
      await expect(confirmation).rejects.toThrow("commit acknowledgement lost");
      expect(deleteCalendarEvent).not.toHaveBeenCalled();
    } else {
      await expect(confirmation).rejects.toThrow("commit acknowledgement lost");
      expect(deleteCalendarEvent).toHaveBeenCalledExactlyOnceWith({
        event: expect.objectContaining({ uid: decision.uid }),
        bookingReferences: [calendarReference],
        verifyDeletion: true,
      });
    }
    expect(lock).toHaveBeenCalledTimes(2);
    expect(createCalendarEvent).toHaveBeenCalledTimes(1);
    expect(taskCreate).toHaveBeenCalledTimes(1);
  });

  it("não registra confirmação de Meet sem o link do calendário", async () => {
    createCalendarEvent.mockResolvedValueOnce({
      results: [{ success: true, createdEvent: {} }],
      referencesToCreate: [calendarReference],
    });
    await expect(createAgendaIaDeps(scope).decideBooking(decision)).rejects.toThrow(
      "Operator confirmation could not create the calendar event and meeting"
    );
    expect(confirmationUpdate).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
    expect(deleteCalendarEvent).toHaveBeenCalledTimes(1);
  });

  it("não aceita outra sala de vídeo quando o compromisso foi marcado como Meet", async () => {
    createCalendarEvent.mockImplementationOnce(async (event) => {
      event.location = "integrations:daily";
      event.videoCallData = { type: "daily_video" };
      return {
        results: [{ success: true, type: "daily_video" }],
        referencesToCreate: [{ type: "daily_video", uid: "temporary-video-room" }],
      };
    });
    await expect(createAgendaIaDeps(scope).decideBooking(decision)).rejects.toThrow(
      "Operator confirmation could not create the calendar event and meeting"
    );
    expect(confirmationUpdate).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
    expect(deleteCalendarEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        bookingReferences: [{ type: "daily_video", uid: "temporary-video-room" }],
        verifyDeletion: true,
      })
    );
  });

  it("uma alteração concorrente bloqueia o CAS sem agendar webhook", async () => {
    bookingUpdate.mockResolvedValueOnce({ count: 0 });
    await expect(createAgendaIaDeps(scope).decideBooking(decision)).rejects.toMatchObject({ status: 409 });
    expect(createCalendarEvent).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it("mantém decisão repetida idempotente e recusa alteração terminal", async () => {
    bookingFind.mockResolvedValue({
      ...pending,
      status: "ACCEPTED",
      metadata: { ...pending.metadata, nexusOperatorDecision: "confirm" },
    });
    await expect(createAgendaIaDeps(scope).decideBooking(decision)).resolves.toMatchObject({
      status: "accepted",
    });
    await expect(
      createAgendaIaDeps(scope).decideBooking({ ...decision, decision: "reject" })
    ).rejects.toMatchObject({ status: 409 });
    expect(bookingUpdate).not.toHaveBeenCalled();
    expect(createCalendarEvent).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
  });

  it("restringe pending sem pagamento, com assinatura ativa e dentro do escopo", async () => {
    bookingFind.mockResolvedValueOnce(null).mockResolvedValueOnce({ ...pending, payment: [{ id: 1 }] });
    await expect(createAgendaIaDeps(scope).decideBooking(decision)).rejects.toMatchObject({ status: 404 });
    await expect(createAgendaIaDeps(scope).decideBooking(decision)).rejects.toMatchObject({ status: 409 });
    webhookFind.mockResolvedValue(null);
    await expect(createAgendaIaDeps(scope).decideBooking(decision)).rejects.toMatchObject({ status: 503 });
    await expect(createAgendaIaDeps().decideBooking(decision)).rejects.toMatchObject({ status: 409 });
    expect(bookingUpdate).not.toHaveBeenCalled();
    expect(taskCreate).not.toHaveBeenCalled();
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    "CRON_SECRET",
    "NEXUS_AGENDA_DECISIONS_ENABLED",
  ])("sem %s não oferece nem grava decisão", async (key) => {
    vi.stubEnv(key, undefined);
    const deps = createAgendaIaDeps(scope);
    await expect(deps.findBookings({ ownerId: 7, email: attendee.email, now })).resolves.toMatchObject([
      { canDecide: false },
    ]);
    await expect(deps.decideBooking(decision)).rejects.toMatchObject({ status: 409 });
    expect(transaction).not.toHaveBeenCalled();
  });

  it("relê o titular sem campos privados ou presença global por vaga", async () => {
    const booker = { id: 8, email: attendee.email, phoneNumber: null, noShow: false };
    const row = {
      ...pending,
      status: "ACCEPTED",
      attendees: [booker],
      metadata: { nexusAttendedBookerId: booker.id },
    };
    bookingList.mockResolvedValue([
      row,
      { ...row, uid: "shared-seat", eventType: { seatsPerTimeSlot: 3 } },
    ]);
    const uids = [row.uid, "shared-seat"];
    await expect(createAgendaIaDeps().bookingStates(7, uids)).rejects.toMatchObject({ status: 404 });
    await expect(createAgendaIaDeps(scope).bookingStates(7, uids)).resolves.toEqual([
      {
        uid: row.uid,
        title: row.title,
        status: "accepted",
        attendee: { email: attendee.email, phone: null },
        attendance: "showed",
      },
    ]);
    expect(bookingList).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 7, uid: { in: uids } },
        select: expect.objectContaining({
          attendees: expect.objectContaining({ orderBy: { id: "asc" }, take: 1 }),
        }),
      })
    );
  });

  it("expõe canDecide apenas para a pendência elegível", async () => {
    const request = { ownerId: 7, email: attendee.email, now };
    const deps = createAgendaIaDeps(scope);
    await expect(deps.findBookings(request)).resolves.toMatchObject([{ canDecide: true }]);
    await expect(createAgendaIaDeps().findBookings(request)).resolves.toMatchObject([{ canDecide: false }]);
    bookingList.mockResolvedValue([{ ...pending, recurringEventId: "series" }]);
    await expect(deps.findBookings(request)).resolves.toMatchObject([{ canDecide: false }]);
  });

  it("worker assina marcador de topo, exige resposta positiva e respeita assinatura inativa", async () => {
    await createAgendaIaDeps(scope).decideBooking(decision);
    const payload = taskCreate.mock.calls[0][0].data.payload;
    webhookFind.mockResolvedValue({ secret: "fixture" });
    sendGeneric
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    await expect(sendWebhook(payload)).rejects.toThrow("503");
    await expect(sendWebhook(payload)).resolves.toBeUndefined();
    expect(sendGeneric.mock.calls[0][0]).toMatchObject({
      rootData: { nexusOperatorDecision: "confirm" },
      secretKey: "fixture",
    });
    expect(sendGeneric.mock.calls[1]).toEqual(sendGeneric.mock.calls[0]);
    webhookFind.mockResolvedValue(null);
    await expect(sendWebhook(payload)).rejects.toThrow("subscription unavailable");
    expect(sendGeneric).toHaveBeenCalledTimes(2);
  });

  it("envia duas tentativas com corpo e assinatura idênticos, usando segredo derivado da subconta", async () => {
    const sender = await vi.importActual<typeof import("@calcom/features/webhooks/lib/sendPayload")>(
      "@calcom/features/webhooks/lib/sendPayload"
    );
    const teamEvents = await vi.importActual<typeof import("./teamEventTypes")>("./teamEventTypes");
    sendGeneric.mockImplementation(sender.sendGenericWebhookPayload);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("NEXUS_AGENDA_MOTOR_WEBHOOK_URL", "https://nexus.example.test/webhook");
    vi.stubEnv("NEXUS_AGENDA_TEAM_WEBHOOK_SECRET", "synthetic-test-key");
    try {
      const scoped = teamEvents.webhookFor(scope);
      webhookFind
        .mockResolvedValueOnce({ ...subscription, subscriberUrl: scoped.subscriberUrl })
        .mockResolvedValue({ secret: scoped.secret });
      await createAgendaIaDeps(scope).decideBooking(decision);
      const payload = taskCreate.mock.calls[0][0].data.payload;
      await expect(sendWebhook(payload)).rejects.toThrow("503");
      await expect(sendWebhook(payload)).resolves.toBeUndefined();
      expect(fetchMock.mock.calls[1]).toEqual(fetchMock.mock.calls[0]);
      const [url, request] = fetchMock.mock.calls[0];
      const expected = createHmac("sha256", "synthetic-test-key")
        .update("agenda-webhook:tenant:workspace")
        .digest("hex");
      expect(url).toBe("https://nexus.example.test/webhook?tenant=tenant&workspace=workspace");
      expect(request.headers["X-Cal-Signature-256"]).toBe(
        createHmac("sha256", expected).update(request.body).digest("hex")
      );
      expect(JSON.parse(request.body)).toMatchObject({
        nexusOperatorDecision: "confirm",
        triggerEvent: "BOOKING_CREATED",
        payload: { uid: decision.uid, metadata: { nexusRequestedByOperator: "true" } },
      });
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("cron sem segredo rejeita Bearer undefined antes de instanciar a fila", async () => {
    const { GET } = await import("@calcom/features/tasker/api/cron");
    const { NextRequest } = await import("next/server");
    vi.stubEnv("CRON_SECRET", undefined);
    try {
      const response = await GET(
        new NextRequest("https://agenda.example.test/api/tasks/cron", {
          headers: { authorization: "Bearer undefined" },
        })
      );
      expect(response.status).toBe(401);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
