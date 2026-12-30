// @vitest-environment node
// Ligacao real da agenda da IA com o servico de reserva: marcas de horario personalizado, titulo, convidados e a
// conferencia de ocupacao do dono. Prisma e servicos entram como dubles; o que se prova aqui e o que sai de cada chamada.
import { beforeEach, describe, expect, it, vi } from "vitest";

const createBookingMock = vi.fn(async (_input: unknown) => ({ uid: "uid-criado-1" }));
const getBusyTimesMock = vi.fn();
const findOwnerMock = vi.fn();
const findVerificationMock = vi.fn();
const eventTypeFind = vi.fn();
const oooFind = vi.fn();

vi.mock("@calcom/prisma", () => ({
  default: {
    eventType: { findUnique: (i: unknown) => eventTypeFind(i) },
    outOfOfficeEntry: { findFirst: (i: unknown) => oooFind(i) },
  },
}));
vi.mock("@calcom/prisma/client", () => ({ Prisma: { TransactionIsolationLevel: { Serializable: "Serializable" } } }));
vi.mock("@calcom/prisma/enums", () => ({ CreationSource: { WEBAPP: "WEBAPP" } }));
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

import { createAgendaIaDeps } from "./agendaIaDeps";

const base = {
  ownerId: 7,
  eventTypeId: 11,
  start: "2026-11-04T14:00:00.000Z",
  timeZone: "America/Sao_Paulo",
  name: "Ana",
  email: "ana@example.com",
};
const sentBooking = () => createBookingMock.mock.calls[0][0] as {
  bookingData: Record<string, unknown> & { responses: Record<string, unknown> };
  bookingMeta: Record<string, unknown>;
};

describe("createAgendaIaDeps", () => {
  beforeEach(() => {
    for (const m of [createBookingMock, getBusyTimesMock, findOwnerMock, findVerificationMock, eventTypeFind, oooFind])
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
    findOwnerMock.mockResolvedValue({ email: "dono@example.com", username: "dono", credentials: [{ id: 1 }], userLevelSelectedCalendars: [{ id: "cal" }] });
    getBusyTimesMock.mockResolvedValue([]);
    const start = new Date("2026-11-04T14:00:00.000Z");
    const end = new Date("2026-11-04T15:00:00.000Z");
    expect(await createAgendaIaDeps().ownerBusy({ ownerId: 7, eventTypeId: 11, start, end, excludeUid: "u1" })).toBe("free");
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
    expect(getBusyTimesMock.mock.calls[0][0].selectedCalendars).toEqual([{ externalId: "tipo", eventTypeId: 11 }]);
  });

  it("ocupacao do dono: sobreposicao parcial ocupa, encostar no limite nao, ausencia recusa, agenda externa fora do ar lanca", async () => {
    eventTypeFind.mockResolvedValue({ beforeEventBuffer: 0, afterEventBuffer: 0, seatsPerTimeSlot: null });
    oooFind.mockResolvedValue(null);
    findOwnerMock.mockResolvedValue({ email: "dono@example.com", username: "dono", credentials: [], userLevelSelectedCalendars: [] });
    const deps = createAgendaIaDeps();
    const start = new Date("2026-11-04T14:00:00.000Z");
    const end = new Date("2026-11-04T15:00:00.000Z");
    getBusyTimesMock.mockResolvedValue([{ start: new Date("2026-11-04T14:45:00.000Z"), end: new Date("2026-11-04T15:30:00.000Z") }]);
    expect(await deps.ownerBusy({ ownerId: 7, eventTypeId: 11, start, end })).toBe("busy");
    getBusyTimesMock.mockResolvedValue([{ start: new Date("2026-11-04T15:00:00.000Z"), end: new Date("2026-11-04T16:00:00.000Z") }]);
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
    expect(await deps.eventTypePolicy(11, 7)).toEqual({ disableGuests: true, ownerEmail: "dono@example.com", lockable: true });
    expect((await deps.eventTypePolicy(11, 8))?.lockable).toBe(false);
    eventTypeFind.mockResolvedValue({ ...row, metadata: {} });
    expect((await deps.eventTypePolicy(11, 7))?.lockable).toBe(false);
    eventTypeFind.mockResolvedValue({ ...row, seatsPerTimeSlot: 4 });
    expect((await deps.eventTypePolicy(11, 7))?.lockable).toBe(false);
    // limites e restricao so sao conferidos no caminho padrao: com qualquer um, horario personalizado e recusado
    for (const rule of [{ bookingLimits: { PER_DAY: 3 } }, { durationLimits: { PER_WEEK: 120 } }, { restrictionScheduleId: 5 }, { parentId: 9 }]) {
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
