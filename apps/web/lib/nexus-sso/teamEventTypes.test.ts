import { createHmac } from "node:crypto";
import { SchedulingType } from "@calcom/prisma/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ensureNexusEventTypeWebhook,
  ensureNexusUserWebhook,
  nexusEventTypeInputSchema,
  requestCalendarDraft,
  upsertNexusEventType,
} from "./eventTypes";
import {
  calendarPreferences,
  calendarPreferencesSchema,
  nexusTeamEventTypeInputSchema,
  prepareAttendanceWebhook,
  preparePendingWebhook,
  runNexusTeamEventTypeOp,
  webhookFor,
} from "./teamEventTypes";

const { db, resolveNexusUser, listCalendars } = vi.hoisted(() => ({
  listCalendars: vi.fn(),
  db: {
    booking: { findUnique: vi.fn() },
    bookingSeat: { findFirst: vi.fn(), findMany: vi.fn() },
    user: { findUnique: vi.fn(), findFirst: vi.fn() },
    credential: { findFirst: vi.fn() },
    selectedCalendar: { updateMany: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
    destinationCalendar: { upsert: vi.fn() },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
    webhook: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
      deleteMany: vi.fn(),
    },
    team: { findFirst: vi.fn(), update: vi.fn() },
    membership: { upsert: vi.fn(), deleteMany: vi.fn() },
    host: { upsert: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    eventType: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn() },
    $transaction: vi.fn(),
  },
  resolveNexusUser: vi.fn(),
}));
vi.mock("@calcom/prisma", () => ({ default: db }));
vi.mock("./provision", () => ({ resolveNexusUser }));
vi.mock("@calcom/app-store/delegationCredential", () => ({
  getUsersCredentialsIncludeServiceAccountKey: async () => [
    { id: 9, userId: 10, invalid: false, type: "test_calendar" },
  ],
}));
vi.mock("@calcom/features/calendars/lib/CalendarManager", () => ({
  getCalendarCredentials: (credentials: unknown[]) => credentials,
  getConnectedCalendars: listCalendars,
}));

const requestKey = "b89a4267-044c-4cc1-99da-6f73d336ffc8";
const payload = {
  op: "upsert",
  tenantId: "3c8eace9-5778-4f72-bacf-7d8996e2aaaa",
  workspaceKey: "workspace-test",
  teamName: "Equipe",
  calendar: {
    eventTypeId: null,
    requestKey,
    serviceCollective: true,
    servicePageId: requestKey,
    title: "Consulta em dupla",
    lengthMinutes: 45,
    description: null,
    kind: "collective",
    distribution: "availability",
    hidden: true,
    hosts: [
      { sub: "first:workspace-test", email: "first@example.com", name: "First", priority: 2 },
      { sub: "second:workspace-test", email: "second@example.com", name: "Second", priority: 2 },
    ],
  },
};

describe("service collective calendar", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    db.bookingSeat.findMany.mockResolvedValue([]);
    db.webhook.findMany.mockResolvedValue([]);
    vi.stubEnv("NEXUS_AGENDA_MOTOR_WEBHOOK_URL", "http://localhost/api/webhook");
    vi.stubEnv("NEXUS_AGENDA_TEAM_WEBHOOK_SECRET", "test-only");
    db.team.findFirst.mockResolvedValue({ id: 7, slug: "equipe-ficticia", name: "Minha equipe" });
    db.membership.upsert.mockResolvedValue({ id: 6 });
    db.host.findMany.mockResolvedValue([{ userId: 20 }, { userId: 21 }]);
    resolveNexusUser.mockImplementation(({ sub }) =>
      Promise.resolve({ id: sub.startsWith("first:") ? 20 : 21 })
    );
    db.eventType.findMany.mockResolvedValue([
      {
        id: 91,
        schedulingType: SchedulingType.COLLECTIVE,
        hosts: [],
        metadata: { nexusCollectiveServiceId: requestKey, nexusCollectivePageId: requestKey },
      },
      { id: 92, schedulingType: SchedulingType.ROUND_ROBIN, hosts: [] },
    ]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([undefined, 42, 10, 11])("seat reschedule isolates the exact seat for user %s", async (userId) => {
    const { getBookingForReschedule } = await import("@calcom/features/bookings/lib/get-booking");
    const phone = "+12025550101";
    const own = { name: "B", email: "same@example.test", bookingSeat: { id: 2, referenceUid: "own" } };
    const other = { ...own, name: "A", bookingSeat: { id: 1, referenceUid: "other" } };
    const booking = { uid: "group", userId: 10, eventType: { hosts: [{ userId: 11 }] } };
    db.bookingSeat.findFirst.mockResolvedValue({
      id: 2,
      booking,
      data: { description: "B", responses: { attendeePhoneNumber: "+12025550102" } },
    });
    db.booking.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({
      ...booking,
      attendees: [other, own],
      smsReminderNumber: phone,
      customInputs: { contact: phone },
      location: phone,
      responses: { smsReminderNumber: phone, location: { value: "phone", optionValue: phone } },
      description: phone,
      startTime: new Date(),
      endTime: new Date(),
    });
    const result = await getBookingForReschedule("own", userId);
    expect(result?.attendees).toEqual([own]);
    expect(result?.responses).toEqual({ attendeePhoneNumber: "+12025550102" });
    expect(result?.description).toBe("B");
    if (userId === 10 || userId === 11) {
      expect(result?.smsReminderNumber).toBe(phone);
    } else {
      expect(result?.smsReminderNumber).toBeNull();
      expect(JSON.stringify(result)).not.toContain(phone);
    }
  });

  it("seat privacy preserves a host phone and restores only the current seat location", async () => {
    const { sharedSeatLocation } = await import("@calcom/features/bookings/lib/get-booking");
    const phone = "+12025550101";
    expect(sharedSeatLocation(phone, null)).toBeNull();
    expect(sharedSeatLocation("Rua A", { location: { optionValue: "Rua A" } })).toBeNull();
    expect(sharedSeatLocation(phone, { nexusSeatLocationSource: "seat" })).toBeNull();
    expect(sharedSeatLocation(phone, { nexusSeatLocationSource: "booking" })).toBe(phone);
    const { handleSeatsEventTypeOnBooking } = await import("../booking");
    db.bookingSeat.findFirst.mockResolvedValue({
      attendee: { email: "b@example.test" },
      data: { responses: { location: { value: "attendeeInPerson", optionValue: "Rua B" } } },
      referenceUid: "own",
    });
    const info = await handleSeatsEventTypeOnBooking(
      { seatsShowAttendees: false, seatsShowAvailabilityCount: false, locations: [{ type: "attendeeInPerson" }] },
      { id: 7, location: "Rua A" },
      "own"
    );
    expect(info.location).toBe("Rua B");
    const updated = await handleSeatsEventTypeOnBooking(
      { seatsShowAttendees: false, seatsShowAvailabilityCount: false, locations: [{ type: "phone" }] },
      { id: 7, location: "Sala nova", metadata: { nexusSeatLocationSource: "booking" } },
      "own"
    );
    expect(updated.location).toBe("Sala nova");
    expect(updated.responses).not.toHaveProperty("location");
  });

  it("seat privacy checks every legacy seat before sharing a host location", async () => {
    const { handleSeatsEventTypeOnBooking } = await import("../booking");
    const event = {
      seatsShowAttendees: true,
      seatsShowAvailabilityCount: false,
      locations: [{ type: "inPerson", address: "Sala" }],
    };
    const booking = { id: 7, location: "Sala", responses: { location: { value: "inPerson", optionValue: "" } } };
    expect((await handleSeatsEventTypeOnBooking(event, { ...booking })).location).toBe("Sala");
    db.bookingSeat.findMany.mockResolvedValueOnce([
      { data: { responses: booking.responses } },
      { data: { responses: { location: { value: "attendeeInPerson", optionValue: "Sala" } } } },
    ]);
    // The value matches what the host configured, so it is safe even if a seat repeats it.
    expect((await handleSeatsEventTypeOnBooking(event, { ...booking })).location).toBe("Sala");
    // Unmarked and not configured: hidden even after whoever typed it left the class.
    db.bookingSeat.findMany.mockResolvedValueOnce([
      { data: { responses: { location: { value: "attendeeInPerson", optionValue: "Rua B" } } } },
    ]);
    expect((await handleSeatsEventTypeOnBooking(event, { id: 7, location: "Rua A" })).location).toBeNull();
    const { sharedSeatLocation } = await import("@calcom/features/bookings/lib/get-booking");
    expect(sharedSeatLocation("integrations:daily", null, undefined, { seats: [] })).toBe("integrations:daily");

    const { seatAllowedLocations, seatLocationType } = await import("@calcom/app-store/locations");
    const stored = [{ type: "attendeeInPerson" }, { type: "somewhereElse" }, { type: "phone" }, { type: "link" }];
    expect(seatAllowedLocations(stored)).toEqual([{ type: "link" }]);
    expect(seatLocationType(stored, "attendeeInPerson")).toBe("link");
    expect(seatLocationType(stored.slice(0, 3), "Rua A")).toBe("conferencing");
  });

  it("seat privacy keeps the signed-in attendee's controls when the roster is closed", async () => {
    const { handleSeatsEventTypeOnBooking } = await import("../booking");
    const own = { name: "B", email: "b@example.test", phoneNumber: "+12025550102" };
    const other = { name: "A", email: "a@example.test", phoneNumber: "+12025550101" };
    const event = { title: "Aula", seatsShowAttendees: false, seatsShowAvailabilityCount: false };
    const seatsReferences = [{ referenceUid: "other" }, { referenceUid: "own" }];
    const booking = { id: 7, title: "Aula A", attendees: [other, own], seatsReferences };
    db.bookingSeat.findFirst.mockResolvedValue({ attendee: own, data: {}, referenceUid: "own" });
    const info = await handleSeatsEventTypeOnBooking(event, { ...booking }, undefined, false, "B@example.test");
    expect(db.bookingSeat.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { bookingId: 7, attendee: { email: { equals: "B@example.test", mode: "insensitive" }, bookingId: 7 } },
    }));
    expect(info.attendees).toEqual([own]);
    expect(info.seatsReferences).toEqual([{ referenceUid: "own" }]);
    expect(info.title).toBe("Aula");
    const manager = await handleSeatsEventTypeOnBooking(event, { ...booking }, undefined, true);
    expect(manager.attendees).toEqual([other, own]);
    expect(manager.seatsReferences).toEqual(seatsReferences);
  });

  it("public seat roster excludes other attendees' phones and seat links", async () => {
    const { handleSeatsEventTypeOnBooking } = await import("../booking");
    const own = { name: "A", email: "a@example.test", phoneNumber: "+12025550101" };
    const other = { name: "B", email: "b@example.test", phoneNumber: "+12025550102" };
    db.bookingSeat.findFirst.mockResolvedValue({ attendee: own, data: {}, referenceUid: "own" });
    const info = await handleSeatsEventTypeOnBooking(
      { seatsPerTimeSlot: 3, seatsShowAttendees: true, seatsShowAvailabilityCount: true },
      {
        id: 7,
        attendees: [other, own],
        location: other.phoneNumber,
        responses: { location: { value: "phone", optionValue: other.phoneNumber } },
        metadata: { phone: other.phoneNumber, videoCallUrl: "https://example.test/room" },
        customInputs: { phone: other.phoneNumber },
        smsReminderNumber: other.phoneNumber,
        seatsReferences: [{ referenceUid: "other" }, { referenceUid: "own" }],
      },
      "own",
      false
    );
    expect(db.bookingSeat.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { bookingId: 7, referenceUid: "own" } })
    );
    expect(info.seatsReferences).toEqual([{ referenceUid: "own" }]);
    expect(info.metadata).toEqual({ videoCallUrl: "https://example.test/room" });
    expect(info.attendees).toHaveLength(2);
    expect(JSON.stringify(info)).toContain(own.phoneNumber);
    expect(JSON.stringify(info)).not.toContain(other.phoneNumber);
  });

  it("calendar preferences scope selections and reject unknown or read-only destinations", async () => {
    const user = { id: 10, email: "owner@example.test" };
    const input = calendarPreferencesSchema.parse({
      op: "calendar_preferences",
      tenantId: payload.tenantId,
      workspaceKey: payload.workspaceKey,
    });
    const binding = {
      credentialId: 9,
      externalId: "private-id",
      integration: "test_calendar",
      delegationCredentialId: null,
    };
    listCalendars.mockResolvedValue({
      connectedCalendars: [
        {
          credentialId: 9,
          integration: { type: binding.integration },
          calendars: [{ ...binding, name: "Sala", readOnly: true }],
        },
      ],
    });
    db.user.findFirst.mockResolvedValue({ id: 10 });
    db.user.findUnique.mockResolvedValue({
      selectedCalendars: [],
      destinationCalendar: null,
      metadata: null,
    });
    const first = await calendarPreferences(user, input);
    const calendarId = first?.calendars[0].id;
    if (!calendarId) throw new Error("expected a calendar");
    expect(JSON.stringify(first)).not.toMatch(/private-id|credentialId|test_calendar/);
    await expect(
      calendarPreferences(user, { ...input, change: { kind: "destination", calendarId } })
    ).resolves.toBeNull();
    await expect(
      calendarPreferences(user, {
        ...input,
        workspaceKey: "other",
        change: { kind: "conflict", calendarId, enabled: true },
      })
    ).resolves.toBeNull();
    expect(db.$transaction).not.toHaveBeenCalled();
    db.$transaction.mockImplementation((run) => run(db));
    db.credential.findFirst.mockResolvedValue({ id: 9 });
    db.selectedCalendar.updateMany.mockResolvedValue({ count: 0 });
    await calendarPreferences(user, { ...input, change: { kind: "conflict", calendarId, enabled: true } });
    expect(db.selectedCalendar.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { ...binding, eventTypeId: null, userId: 10 },
      })
    );
    const where = {
      userId: 10,
      eventTypeId: null,
      integration: binding.integration,
      externalId: binding.externalId,
    };
    db.selectedCalendar.updateMany.mockResolvedValue({ count: 1 });
    for (const credentialId of [null, 8]) {
      const legacy = { ...binding, credentialId };
      db.user.findUnique.mockResolvedValue({
        selectedCalendars: [legacy],
        destinationCalendar: legacy,
        metadata: null,
      });
      const state = await calendarPreferences(user, input);
      expect(state?.calendars[0]).toMatchObject({ conflict: true, destination: false });
      await calendarPreferences(user, { ...input, change: { kind: "conflict", calendarId, enabled: true } });
      expect(db.selectedCalendar.updateMany).toHaveBeenCalledWith({
        where,
        data: { credentialId: 9, delegationCredentialId: null },
      });
      await calendarPreferences(user, { ...input, change: { kind: "conflict", calendarId, enabled: false } });
      expect(db.selectedCalendar.deleteMany).toHaveBeenCalledWith({ where });
    }
    expect(db.selectedCalendar.create).toHaveBeenCalledOnce();
  });

  it("signs a calendar draft for the authenticated user's scope and rejects malformed output", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_999);
    vi.stubEnv("NEXUS_AGENDA_MOTOR_WEBHOOK_URL", "https://example.test/webhook");
    const target = webhookFor(payload);
    db.webhook.findMany.mockResolvedValue([target]);
    const draft = { title: "Reunião", length: 45, description: "Conversa inicial" };
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(draft));
    vi.stubGlobal("fetch", send);
    try {
      await expect(requestCalendarDraft(10, " Exemplo ")).resolves.toEqual({
        draft: { ...draft, slug: "reuniao" },
      });
    } finally {
      now.mockRestore();
    }
    expect(db.webhook.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 10, eventTypeId: null, active: true }),
      })
    );
    const [url, options] = send.mock.calls[0];
    expect(String(url)).toBe(
      `https://example.test/api/nexus/agenda/motor/calendario/rascunho?tenant=${payload.tenantId}&workspace=${payload.workspaceKey}`
    );
    const body = String(options?.body);
    expect(JSON.parse(body)).toEqual({ request: "Exemplo", expiresAt: 1_800_000_025 });
    expect(options?.headers).toMatchObject({
      "x-cal-signature-256": createHmac("sha256", target.secret)
        .update(`agenda-calendar-draft:v1:${body}`)
        .digest("hex"),
    });
    for (const invalid of [{ length: 0 }, { title: "<script>" }, { description: "www.example.test" }]) {
      send.mockResolvedValueOnce(Response.json({ ...draft, ...invalid }));
      await expect(requestCalendarDraft(10, "Exemplo")).resolves.toEqual({ error: "agenda_ai_invalid" });
    }
    db.webhook.findMany.mockResolvedValue([{ ...target, secret: "other" }]);
    await expect(requestCalendarDraft(10, "Exemplo")).resolves.toEqual({ error: "agenda_ai_session" });
    expect(send).toHaveBeenCalledTimes(4);
    expect(db.eventType.create).not.toHaveBeenCalled();
  });

  it("updates rental metadata alone and preserves it when an older caller omits the type", async () => {
    const input = {
      nexusServiceId: requestKey,
      eventTypeId: 7,
      title: "Sala",
      lengthMinutes: 60,
      description: null,
      hidden: false,
      position: 1,
    };
    const saved = { id: 7, slug: "sala", metadata: { requiresBookingPayment: true } };
    db.eventType.findFirst.mockResolvedValue(saved);
    db.eventType.update.mockResolvedValue(saved);
    expect(nexusEventTypeInputSchema.safeParse({ ...input, nexusServiceTipo: "outro" }).success).toBe(false);
    await upsertNexusEventType(
      10,
      nexusEventTypeInputSchema.parse({ ...input, nexusServiceTipo: "aluguel" })
    );
    const { metadata } = db.eventType.update.mock.calls[0][0].data;
    expect(metadata).toEqual({
      requiresBookingPayment: true,
      nexusServiceId: requestKey,
      nexusServiceTipo: "aluguel",
    });
    db.eventType.findFirst.mockResolvedValue({ ...saved, metadata });
    await upsertNexusEventType(10, nexusEventTypeInputSchema.parse(input));
    expect(db.eventType.update.mock.calls[1][0].data).not.toHaveProperty("metadata");
    await upsertNexusEventType(10, { ...input, nexusServiceTipo: "servico" });
    expect(db.eventType.update.mock.calls[2][0].data.metadata.nexusServiceTipo).toBe("servico");
  });

  it("subscribes new user and event webhooks without reviving inactive ones", async () => {
    const target = webhookFor(payload);
    db.webhook.findMany.mockResolvedValue([]);
    await ensureNexusUserWebhook(10, target);
    await ensureNexusEventTypeWebhook(91, target);
    expect(db.webhook.create).toHaveBeenCalledTimes(2);
    for (const [{ data }] of db.webhook.create.mock.calls) {
      expect(data.eventTriggers).toContain("BOOKING_NO_SHOW_UPDATED");
    }
    db.webhook.findMany.mockResolvedValue([
      { id: "opt-out", active: false, subscriberUrl: target.subscriberUrl },
    ]);
    await ensureNexusUserWebhook(10, target);
    await ensureNexusEventTypeWebhook(91, target);
    expect(db.webhook.create).toHaveBeenCalledTimes(2);
    expect(db.webhook.updateMany).not.toHaveBeenCalled();
    expect(db.webhook.deleteMany).not.toHaveBeenCalled();
  });

  it("only upgrades active subscriptions and retains extra triggers", async () => {
    const target = webhookFor(payload);
    db.webhook.findMany.mockResolvedValue([
      { id: "opt-out", active: false, subscriberUrl: target.subscriberUrl },
      { id: "live", active: true, eventTriggers: ["MEETING_STARTED"], subscriberUrl: target.subscriberUrl },
    ]);
    db.webhook.updateMany.mockResolvedValue({ count: 1 });
    await ensureNexusUserWebhook(10, target);
    const [{ where, data }] = db.webhook.updateMany.mock.calls[0];
    expect(where).toMatchObject({ active: true, id: "live", userId: 10, eventTypeId: null });
    expect(data).not.toHaveProperty("active");
    expect(data.eventTriggers).toEqual(
      expect.arrayContaining(["BOOKING_NO_SHOW_UPDATED", "MEETING_STARTED"])
    );
    expect(db.webhook.deleteMany).not.toHaveBeenCalled();
  });

  it("does not repoint another account and treats a concurrent identical creation as one subscription", async () => {
    const target = webhookFor(payload);
    const other = new URL(target.subscriberUrl);
    other.searchParams.set("workspace", "other-workspace");
    db.webhook.findMany.mockResolvedValueOnce([
      { id: "other", active: true, subscriberUrl: other.toString(), eventTriggers: ["BOOKING_CREATED"] },
    ]);
    await expect(ensureNexusEventTypeWebhook(91, target)).rejects.toThrow("webhook de outra subconta");
    expect(db.webhook.updateMany).not.toHaveBeenCalled();
    expect(db.webhook.create).not.toHaveBeenCalled();

    db.webhook.findMany.mockResolvedValue([]);
    db.webhook.create.mockRejectedValueOnce({ code: "P2002" });
    db.webhook.findUnique.mockImplementation(({ where }) =>
      Promise.resolve({
        eventTypeId: 91,
        subscriberUrl: target.subscriberUrl,
        secret: target.secret,
        active: true,
        id: where.id,
      })
    );
    await expect(ensureNexusEventTypeWebhook(91, target)).resolves.toBeUndefined();
    const id = db.webhook.create.mock.calls[0][0].data.id;
    expect(id).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(db.webhook.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id } }));
    await ensureNexusEventTypeWebhook(91, target);
    expect(db.webhook.create.mock.calls[1][0].data.id).toBe(id);
  });

  it("adds missing events atomically for pending and requires a live account subscription", async () => {
    db.webhook.findFirst.mockResolvedValue(null);
    expect(await preparePendingWebhook(payload, 10, 91)).toBe(false);
    const changes = db.webhook.updateMany.mock.calls.map(([query]) => query);
    expect(changes.map(({ data }) => data.eventTriggers.push)).toEqual([
      "BOOKING_REJECTED",
      "BOOKING_NO_SHOW_UPDATED",
    ]);
    for (const { where, data } of changes) {
      expect(where).toMatchObject({
        ...webhookFor(payload),
        active: true,
        NOT: { eventTriggers: { has: data.eventTriggers.push } },
      });
    }
  });

  it("checks the team calendar itself before attendance, excluding the host's personal webhook", async () => {
    db.eventType.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ teamId: 7 });
    expect(await prepareAttendanceWebhook(payload, 10, 91)).toBe(false);
    expect(db.webhook.updateMany).not.toHaveBeenCalled();
    db.webhook.findFirst.mockResolvedValue({ id: "live" });
    expect(await prepareAttendanceWebhook(payload, 10, 91)).toBe(true);
    expect(db.webhook.updateMany.mock.calls[0][0].where).toMatchObject({
      ...webhookFor(payload),
      active: true,
      OR: [{ eventTypeId: 91 }],
      NOT: { eventTriggers: { has: "BOOKING_NO_SHOW_UPDATED" } },
    });
  });

  it("reconciles attendance on an existing team calendar without reviving an inactive subscription", async () => {
    const input = nexusTeamEventTypeInputSchema.parse({
      ...payload,
      calendar: {
        ...payload.calendar,
        serviceCollective: undefined,
        servicePageId: undefined,
        kind: "round_robin",
        hidden: false,
        eventTypeId: 91,
      },
    });
    db.eventType.findFirst.mockResolvedValue({ id: 91, metadata: {}, teamId: 7 });
    db.webhook.findMany.mockResolvedValue([
      {
        id: "live",
        active: true,
        eventTriggers: ["BOOKING_CREATED"],
        subscriberUrl: webhookFor(payload).subscriberUrl,
      },
    ]);
    db.webhook.updateMany.mockResolvedValue({ count: 1 });
    await runNexusTeamEventTypeOp(10, input);
    expect(db.webhook.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ eventTypeId: 91, id: "live", active: true }),
        data: expect.objectContaining({
          ...webhookFor(payload),
          eventTriggers: expect.arrayContaining(["BOOKING_NO_SHOW_UPDATED"]),
        }),
      })
    );
    db.webhook.updateMany.mockClear();
    db.webhook.findMany.mockResolvedValue([
      {
        id: "off",
        active: false,
        eventTriggers: ["BOOKING_CREATED"],
        subscriberUrl: webhookFor(payload).subscriberUrl,
      },
    ]);
    await runNexusTeamEventTypeOp(10, input);
    expect(db.webhook.updateMany).not.toHaveBeenCalled();
    expect(db.webhook.create).not.toHaveBeenCalled();
    db.webhook.findFirst.mockResolvedValue({ id: "off-at-old-url" });
    db.webhook.findMany.mockResolvedValue([]);
    await runNexusTeamEventTypeOp(10, input);
    expect(db.webhook.create).not.toHaveBeenCalled();
  });

  it("uses fixed hosts and reuses the same calendar when the service title changes", async () => {
    const input = nexusTeamEventTypeInputSchema.parse(payload);
    db.eventType.findFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: 91 });
    db.eventType.create.mockResolvedValue({ id: 91 });

    const first = await runNexusTeamEventTypeOp(10, input);
    const updated = await runNexusTeamEventTypeOp(
      10,
      nexusTeamEventTypeInputSchema.parse({
        ...payload,
        calendar: { ...payload.calendar, title: "Novo nome" },
      })
    );
    expect(first?.map(({ eventTypeId }) => eventTypeId)).toEqual([91]);
    expect(first?.[0]?.serviceCollectiveDraft).toBe(true);
    expect(updated?.map(({ eventTypeId }) => eventTypeId)).toEqual([91]);
    expect(db.eventType.create).toHaveBeenCalledTimes(1);
    expect(db.eventType.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          schedulingType: SchedulingType.COLLECTIVE,
          webhooks: {
            create: expect.objectContaining({
              eventTriggers: expect.arrayContaining(["BOOKING_NO_SHOW_UPDATED"]),
            }),
          },
          metadata: { nexusCollectiveServiceId: requestKey, nexusCollectivePageId: requestKey },
          hosts: {
            create: [
              expect.objectContaining({ userId: 20, isFixed: true }),
              expect.objectContaining({ userId: 21, isFixed: true }),
            ],
          },
        }),
      })
    );
    expect(db.eventType.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { teamId: 7, metadata: { path: ["nexusCollectiveServiceId"], equals: requestKey } },
      })
    );
    expect(db.team.update).toHaveBeenCalledWith({ where: { id: 7 }, data: { isPrivate: true } });
    expect(db.eventType.update).toHaveBeenCalledWith({
      where: { id: 91 },
      data: expect.objectContaining({ title: "Novo nome" }),
    });
  });

  it("returns the winner of a concurrent create without trying a second slug", async () => {
    db.eventType.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 91 });
    db.eventType.create.mockRejectedValueOnce({ code: "P2002" });
    const result = await runNexusTeamEventTypeOp(10, nexusTeamEventTypeInputSchema.parse(payload));
    expect(result?.map(({ eventTypeId }) => eventTypeId)).toEqual([91]);
    expect(db.eventType.create).toHaveBeenCalledTimes(1);
  });

  it("refuses service requests that target an existing calendar by ID or use round robin", () => {
    for (const override of [
      { eventTypeId: 91 },
      { kind: "round_robin" },
      { hidden: false },
      { hosts: [payload.calendar.hosts[0]] },
    ]) {
      expect(
        nexusTeamEventTypeInputSchema.safeParse({
          ...payload,
          calendar: { ...payload.calendar, ...override },
        }).success
      ).toBe(false);
    }
  });
});
