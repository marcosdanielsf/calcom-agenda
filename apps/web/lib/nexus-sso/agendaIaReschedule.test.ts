// Remarcacao de ponta a ponta no servico real de reservas, com banco simulado: a marca de horario personalizado
// (nexusCustomEnd) nao e herdada pela remarcacao publica e e mantida quando o servidor do Nexus remarca.
import prismaMock from "@calcom/testing/lib/__mocks__/prisma";
import {
  createBookingScenario,
  getDate,
  getGoogleCalendarCredential,
  getOrganizer,
  getScenarioData,
  mockCalendarToHaveNoBusySlots,
  mockSuccessfulVideoMeetingCreation,
  TestData,
} from "@calcom/testing/lib/bookingScenario/bookingScenario";
import { BookingStatus } from "@calcom/prisma/enums";
import { getMockRequestDataForBooking } from "@calcom/testing/lib/bookingScenario/getMockRequestDataForBooking";
import { setupAndTeardown } from "@calcom/testing/lib/bookingScenario/setupAndTeardown";
import { describe, expect, it } from "vitest";
import { createAgendaIaDeps } from "./agendaIaDeps";

const TIMEOUT = 20000;
const ORIGINAL_UID = "n5Wv3eHgconAED2j4gcVhP";
const OWNER_ID = 101;
const OTHER_KEYS = { nexusOrigin: "agenda_ia", chaveExtra: "valor-original" };

/** Tipo de 15 min com uma reserva personalizada de 45 min ja gravada. */
async function customBookingScenario() {
  const { dateString: day } = getDate({ dateIncrement: 1 });
  await createBookingScenario(
    getScenarioData({
      eventTypes: [{ id: 1, slotInterval: 15, length: 15, users: [{ id: OWNER_ID }] }],
      bookings: [
        {
          uid: ORIGINAL_UID,
          eventTypeId: 1,
          userId: OWNER_ID,
          status: BookingStatus.ACCEPTED,
          startTime: `${day}T05:00:00.000Z`,
          endTime: `${day}T05:45:00.000Z`,
          metadata: { ...OTHER_KEYS, nexusCustomEnd: "true" },
        },
      ],
      organizer: getOrganizer({
        name: "Organizer",
        email: "organizer@example.com",
        id: OWNER_ID,
        schedules: [TestData.schedules.IstWorkHours],
        credentials: [getGoogleCalendarCredential()],
        selectedCalendars: [TestData.selectedCalendars.google],
      }),
      apps: [TestData.apps["google-calendar"], TestData.apps["daily-video"]],
    })
  );
  mockSuccessfulVideoMeetingCreation({ metadataLookupKey: "dailyvideo" });
  await mockCalendarToHaveNoBusySlots("googlecalendar", { create: { uid: "MOCK_ID" } });
  return day;
}

async function storedBooking(uid: string | null | undefined) {
  const booking = await prismaMock.booking.findUnique({ where: { uid: uid ?? "" } });
  if (!booking) throw new Error("reserva nova nao foi gravada");
  // O link da videochamada e acrescentado pelo proprio servico depois de criar; nao faz parte da heranca.
  const { videoCallUrl: _url, ...metadata } = (booking.metadata ?? {}) as Record<string, unknown>;
  return { booking, metadata };
}

async function publicReschedule(day: string, metadata: Record<string, string>) {
  const { getRegularBookingService } = await import(
    "@calcom/features/bookings/di/RegularBookingService.container"
  );
  const created = await getRegularBookingService().createBooking({
    bookingData: {
      ...getMockRequestDataForBooking({
        data: {
          eventTypeId: 1,
          rescheduleUid: ORIGINAL_UID,
          start: `${day}T04:00:00.000Z`,
          end: `${day}T04:15:00.000Z`,
          responses: {
            email: "booker@example.com",
            name: "Booker",
            location: { optionValue: "", value: "integrations:daily" },
          },
        },
      }),
      metadata,
    },
    bookingMeta: { userId: -1, hostname: "" },
  });
  return storedBooking(created.uid);
}

describe("remarcacao de reserva com horario personalizado", () => {
  setupAndTeardown();

  it(
    "pedido interno nasce pendente e grava a marca do operador",
    async () => {
      const day = await customBookingScenario();
      const created = await createAgendaIaDeps().createBooking({
        ownerId: OWNER_ID,
        eventTypeId: 1,
        start: `${day}T06:00:00.000Z`,
        timeZone: "America/Sao_Paulo",
        name: "Booker",
        email: "booker@example.com",
        status: "unconfirmed",
      });
      const { booking, metadata } = await storedBooking(created.uid);
      expect(booking.status).toBe(BookingStatus.PENDING);
      expect(metadata.nexusRequestedByOperator).toBe("true");
    },
    TIMEOUT
  );

  it(
    "publica: nao herda nexusCustomEnd e preserva as demais chaves",
    async () => {
      const day = await customBookingScenario();
      const { booking, metadata } = await publicReschedule(day, {});
      expect(booking.fromReschedule).toBe(ORIGINAL_UID);
      expect(booking.endTime.toISOString()).toBe(`${day}T04:15:00.000Z`);
      expect(metadata).toEqual(OTHER_KEYS);
    },
    TIMEOUT
  );

  it(
    "publica: marca enviada no corpo tambem e descartada",
    async () => {
      const { metadata } = await publicReschedule(await customBookingScenario(), {
        nexusCustomEnd: "true",
        chaveNova: "do-pedido",
      });
      expect(metadata).toEqual({ ...OTHER_KEYS, chaveNova: "do-pedido" });
    },
    TIMEOUT
  );

  it(
    "pelo agente: reserva personalizada mantem a marca, a duracao e as demais chaves",
    async () => {
      const day = await customBookingScenario();
      const created = await createAgendaIaDeps().createBooking({
        ownerId: OWNER_ID,
        eventTypeId: 1,
        start: `${day}T06:00:00.000Z`,
        end: `${day}T06:45:00.000Z`,
        timeZone: "America/Sao_Paulo",
        name: "Booker",
        email: "booker@example.com",
        rescheduleUid: ORIGINAL_UID,
        relaxed: true,
      });
      const { booking, metadata } = await storedBooking(created.uid);
      expect(booking.fromReschedule).toBe(ORIGINAL_UID);
      expect(booking.endTime.toISOString()).toBe(`${day}T06:45:00.000Z`);
      expect(metadata).toEqual({ ...OTHER_KEYS, nexusCustomEnd: "true" });
    },
    TIMEOUT
  );
});
