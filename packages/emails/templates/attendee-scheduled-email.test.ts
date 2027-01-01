// @vitest-environment node
import type { CalendarEvent, Person } from "@calcom/types/Calendar";
import { beforeEach, describe, expect, it, vi } from "vitest";
import generateIcsFile from "../lib/generateIcsFile";
import renderEmail from "../src/renderEmail";
import AttendeeScheduledEmail from "./attendee-scheduled-email";

const { findUnique } = vi.hoisted(() => ({ findUnique: vi.fn() }));

vi.mock("@calcom/prisma", () => ({
  default: { booking: { findUnique } },
  prisma: {},
}));
vi.mock("@calcom/features/bookings/lib/get-booking", () => ({
  hasSeatLocationSource: () => false,
  legacyLocationSeats: async () => [],
  sharedSeatLocation: () => null,
}));
vi.mock("../src/renderEmail", () => ({
  default: vi.fn(async () => "<html></html>"),
}));
vi.mock("../lib/generateIcsFile", () => ({
  default: vi.fn(() => undefined),
  GenerateIcsRole: { ATTENDEE: "attendee" },
}));
vi.mock("./_base-email", () => ({
  default: class {
    async sendEmail() {
      return "ok";
    }
    getMailerOptions() {
      return { from: "agenda@example.com" };
    }
  },
}));

const t = ((key: string) => key) as never;
const person = (name: string, email: string, phoneNumber: string): Person => ({
  name,
  email,
  phoneNumber,
  timeZone: "UTC",
  language: { translate: t, locale: "en" },
});
const ana = person("Ana Ficticia", "ana@example.com", "+15550000001");
const bruno = person("Bruno Inventado", "bruno@example.com", "+15550000002");

const calEvent = (extra: Partial<CalendarEvent> = {}): CalendarEvent => ({
  type: "aula",
  title: "Aula",
  uid: "uid-1",
  startTime: "2030-01-01T10:00:00Z",
  endTime: "2030-01-01T11:00:00Z",
  organizer: person("Organizadora", "org@example.com", "+15550000000"),
  attendees: [ana, bruno],
  cancellationReason: "motivo de Bruno Inventado",
  rescheduledBy: "bruno@example.com",
  ...extra,
});

async function send(event: CalendarEvent, seatsReferences: number) {
  findUnique.mockResolvedValue({
    metadata: null,
    id: 1,
    responses: null,
    location: null,
    _count: { seatsReferences },
    eventType: {
      title: "Aula",
      description: null,
      bookingFields: null,
      locations: null,
    },
    seatsReferences: [],
  });
  const email = new AttendeeScheduledEmail(event, ana);
  await email.sendEmail();
  const payload = await (
    email as unknown as {
      getNodeMailerPayload(): Promise<Record<string, unknown>>;
    }
  ).getNodeMailerPayload();
  return {
    payload,
    rendered: vi.mocked(renderEmail).mock.calls[0][1] as unknown as {
      calEvent: CalendarEvent;
    },
    ics: vi.mocked(generateIcsFile).mock.calls[0][0].calEvent as CalendarEvent,
  };
}

describe("AttendeeScheduledEmail: participantes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("turma antiga com vagas desligadas não expõe os outros participantes", async () => {
    const event = calEvent();
    const { payload, rendered, ics } = await send(event, 2);
    const sent = JSON.stringify([payload, rendered.calEvent, ics]);

    for (const leak of [bruno.name, bruno.email, bruno.phoneNumber as string]) {
      expect(sent).not.toContain(leak);
    }
    expect(rendered.calEvent.attendees.map(({ email }) => email)).toEqual([
      ana.email,
    ]);
    expect(rendered.calEvent.cancellationReason).toBeNull();
    expect(rendered.calEvent.rescheduledBy).toBeUndefined();
    // O objeto é compartilhado com os outros e-mails.
    expect(event.attendees).toHaveLength(2);
  });

  it("turma antiga mantém o motivo quando a mudança é da reserva inteira", async () => {
    const { rendered } = await send(
      calEvent({ isWholeBookingChange: true, cancellationReason: "feriado" }),
      2
    );

    expect(rendered.calEvent.cancellationReason).toBe("feriado");
  });

  it("reserva sem vagas continua listando os participantes", async () => {
    const { payload, rendered } = await send(calEvent(), 0);

    expect(rendered.calEvent.attendees).toEqual([ana, bruno]);
    expect(rendered.calEvent.cancellationReason).toBe(
      "motivo de Bruno Inventado"
    );
    expect(payload.replyTo).toContain(bruno.email);
  });

  it.each([
    [true, [ana.email, bruno.email]],
    [false, [ana.email]],
  ])(
    "tipo com vagas ligadas respeita seatsShowAttendees=%s",
    async (seatsShowAttendees, expected) => {
      const { rendered } = await send(
        calEvent({ seatsPerTimeSlot: 5, seatsShowAttendees }),
        2
      );

      expect(rendered.calEvent.attendees.map(({ email }) => email)).toEqual(
        expected
      );
    }
  );
});
