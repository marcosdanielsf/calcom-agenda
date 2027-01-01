import { prisma } from "@calcom/prisma/__mocks__/prisma";
import dayjs from "@calcom/dayjs";
import { getBusyCalendarTimes } from "@calcom/features/calendars/lib/CalendarManager";
import { getBusyTimesService } from "@calcom/features/di/containers/BusyTimes";
import { bufferedBookingRange } from "@calcom/features/eventtypes/lib/getDefinedBufferTimes";
import type { CredentialForCalendarService } from "@calcom/types/Credential";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@calcom/prisma", () => ({
  default: prisma,
  prisma,
}));

vi.mock("@calcom/features/calendars/lib/CalendarManager", () => ({
  getBusyCalendarTimes: vi.fn().mockResolvedValue([]),
  createEvent: vi.fn().mockResolvedValue({}),
  updateEvent: vi.fn().mockResolvedValue({}),
  deleteEvent: vi.fn().mockResolvedValue({}),
}));

vi.mock("@calcom/app-store/delegationCredential", () => ({
  enrichHostsWithDelegationCredentials: vi.fn(),
  getUsersCredentialsIncludeServiceAccountKey: vi.fn(),
  getCredentialForSelectedCalendar: vi.fn(),
  findUniqueDelegationCalendarCredential: vi.fn(),
  getAllDelegationCredentialsForUserIncludeServiceAccountKey: vi.fn(),
  getDelegationCredentialOrFindRegularCredential: vi.fn(),
}));

const startOfTomorrow = dayjs().add(1, "day").startOf("day");
const tomorrowDate = startOfTomorrow.format("YYYY-MM-DD");

const mockBookings = ({
  beforeEventBuffer = 0,
  afterEventBuffer = 0,
  seatsPerTimeSlot,
}: {
  beforeEventBuffer?: number;
  afterEventBuffer?: number;
  seatsPerTimeSlot?: number;
}) => [
  {
    id: 1,
    startTime: startOfTomorrow.set("hour", 10).toDate(),
    endTime: startOfTomorrow.set("hour", 11).toDate(),
    title: "Booking Between X and Y",
    userId: 1,
    uid: "xxxx1",
    eventType: {
      id: 1,
      beforeEventBuffer,
      afterEventBuffer,
      seatsPerTimeSlot: seatsPerTimeSlot ?? null,
    },
    _count: {
      seatsReferences: 1,
    },
  },
  {
    id: 2,
    startTime: startOfTomorrow.set("hour", 14).toDate(),
    endTime: startOfTomorrow.set("hour", 15).toDate(),
    title: "Booking Between X and Y",
    userId: 1,
    uid: "xxxx2",
    eventType: {
      id: 1,
      beforeEventBuffer,
      afterEventBuffer,
      seatsPerTimeSlot: seatsPerTimeSlot ?? null,
    },
    ...(seatsPerTimeSlot
      ? {
          _count: {
            seatsReferences: 1,
          },
        }
      : {}),
  },
];

describe("getBusyTimes", () => {
  it("calendar preferences hide external details while retaining busy intervals", async () => {
    const start = startOfTomorrow.set("hour", 8).toDate();
    const end = startOfTomorrow.set("hour", 9).toDate();
    const external = {
      start,
      end,
      title: "Private event",
      source: "private-calendar",
      description: "secret",
    };
    vi.mocked(getBusyCalendarTimes).mockResolvedValueOnce({ success: true, data: [external] });
    vi.mocked(prisma.user.findFirst).mockResolvedValueOnce({ id: 1 } as Awaited<
      ReturnType<typeof prisma.user.findFirst>
    >);
    const busy = await getBusyTimesService().getBusyTimes({
      userId: 1,
      userEmail: "test@example.test",
      username: "test",
      currentBookings: [],
      credentials: [{ id: 1 } as CredentialForCalendarService],
      selectedCalendars: [],
      bypassBusyCalendarTimes: false,
      startTime: startOfTomorrow.toISOString(),
      endTime: startOfTomorrow.add(1, "day").toISOString(),
    });
    expect(busy).toContainEqual({ start, end, source: "busy_time.calendar" });
    expect(JSON.stringify(busy)).not.toMatch(/Private event|private-calendar|secret/);
  });
  it("libera apenas o processamento do profissional e aplica os buffers em ambos os encaixes", async () => {
    const booking = {
      ...mockBookings({ beforeEventBuffer: 7, afterEventBuffer: 8 })[0],
      metadata: { nexusProcessing: "15:30" },
    };
    const params = {
      credentials: [],
      userEmail: "test@example.com",
      username: "test",
      bypassBusyCalendarTimes: false,
      selectedCalendars: [],
      startTime: startOfTomorrow.toISOString(),
      endTime: startOfTomorrow.add(1, "day").toISOString(),
      currentBookings: [booking],
      beforeEventBuffer: 5,
      afterEventBuffer: 10,
    };
    const service = getBusyTimesService();
    const ranges = await service.getBusyTimes({ ...params, userId: 1 });
    expect(
      ranges.map(({ start, end }) => [dayjs(start).format("HH:mm"), dayjs(end).format("HH:mm")])
    ).toEqual([
      ["09:43", "10:20"],
      ["10:35", "11:13"],
    ]);
    const attendeeRanges = await service.getBusyTimes({ ...params, userId: 2 });
    expect(attendeeRanges).toHaveLength(1);
    expect(attendeeRanges[0]).toMatchObject({ start: ranges[0].start, end: ranges[1].end });

    vi.mocked(getBusyCalendarTimes).mockResolvedValueOnce({
      success: true,
      data: [{ start: booking.startTime, end: booking.endTime }],
    });
    const withExternalBusy = await service.getBusyTimes({
      ...params,
      userId: 1,
      credentials: [{ id: 1 } as CredentialForCalendarService],
    });
    expect(withExternalBusy).toContainEqual(
      expect.objectContaining({
        source: "busy_time.calendar",
        start: dayjs(booking.startTime).subtract(10, "minute").toDate(),
        end: dayjs(booking.endTime).add(5, "minute").toDate(),
      })
    );
  });
  it("includes adjacent days for cumulative service buffers", () => {
    const start = new Date("2027-01-02T00:00:00Z");
    const end = new Date("2027-01-03T00:00:00Z");
    expect(bufferedBookingRange(start, end, 240, 1440)).toEqual({
      startDate: new Date("2026-12-31T20:00:00Z"),
      endDate: new Date("2027-01-05T00:00:00Z"),
    });
  });

  it("keeps personal blocks with both buffers and no private title", async () => {
    vi.stubEnv("NEXUS_TIME_BLOCKS_ENABLED", "1");
    try {
      vi.mocked(prisma.$queryRaw).mockResolvedValueOnce([
        {
          start: new Date("2027-01-02T10:00:00Z"),
          end: new Date("2027-01-02T11:00:00Z"),
          title: "private",
        },
      ]);
      const events = await getBusyTimesService().getBusyTimes({
        credentials: [],
        userId: 1,
        userEmail: "test@example.com",
        username: "test",
        bypassBusyCalendarTimes: false,
        selectedCalendars: [],
        startTime: "2027-01-02T00:00:00Z",
        endTime: "2027-01-03T00:00:00Z",
        currentBookings: [],
        beforeEventBuffer: 20,
        afterEventBuffer: 10,
      });
      expect(events).toEqual([
        {
          start: new Date("2027-01-02T09:50:00Z"),
          end: new Date("2027-01-02T11:20:00Z"),
          title: "busy_time",
          source: "time-block",
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("blocks a regular time slot", async () => {
    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimes({
      credentials: [],
      userId: 1,
      userEmail: "exampleuser1@example.com",
      username: "exampleuser1",
      bypassBusyCalendarTimes: false,
      selectedCalendars: [],
      startTime: startOfTomorrow.format(),
      endTime: startOfTomorrow.endOf("day").format(),
      currentBookings: mockBookings({}),
    });
    expect(busyTimes).toEqual([
      expect.objectContaining({
        start: dayjs(`${tomorrowDate}`).startOf("day").set("hour", 10).toDate(),
        end: dayjs(`${tomorrowDate}`).startOf("day").set("hour", 11).toDate(),
        source: "eventType-1-booking-1",
        title: "Booking Between X and Y",
      }),
      expect.objectContaining({
        start: dayjs(`${tomorrowDate}`).startOf("day").set("hour", 14).toDate(),
        end: dayjs(`${tomorrowDate}`).startOf("day").set("hour", 15).toDate(),
        source: "eventType-1-booking-2",
        title: "Booking Between X and Y",
      }),
    ]);
  });
  it("should block before and after buffer times", async () => {
    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimes({
      credentials: [],
      userId: 1,
      userEmail: "exampleuser1@example.com",
      username: "exampleuser1",
      bypassBusyCalendarTimes: false,
      selectedCalendars: [],
      startTime: startOfTomorrow.format(),
      endTime: startOfTomorrow.endOf("day").format(),
      currentBookings: [mockBookings({ beforeEventBuffer: 10 })[0]],
    });
    expect(busyTimes).toEqual([
      expect.objectContaining({
        start: dayjs(`${tomorrowDate}`).startOf("day").set("hour", 9).set("minute", 50).toDate(),
        end: dayjs(`${tomorrowDate}`).startOf("day").set("hour", 11).toDate(),
        source: "eventType-1-booking-1",
        title: "Booking Between X and Y",
      }),
    ]);
  });
  it("should have busy times only if seated with remaining seats when buffers exist", async () => {
    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimes({
      credentials: [],
      userId: 1,
      eventTypeId: 1,
      userEmail: "exampleuser1@example.com",
      username: "exampleuser1",
      bypassBusyCalendarTimes: false,
      selectedCalendars: [],
      startTime: startOfTomorrow.format(),
      endTime: startOfTomorrow.endOf("day").format(),
      currentBookings: [mockBookings({ beforeEventBuffer: 10, seatsPerTimeSlot: 10 })[0]],
    });
    expect(busyTimes).toEqual([
      expect.objectContaining({
        start: dayjs(`${tomorrowDate}`).startOf("day").set("hour", 9).set("minute", 50).toDate(),
        end: dayjs(`${tomorrowDate}`).startOf("day").set("hour", 10).toDate(),
      }),
    ]);
  });
});

describe("getBusyTimesForLimitChecks", () => {
  // Match the six-column projection in getBusyTimesForLimitChecks, not the full Booking row.
  const findLimitBookings = vi.mocked(
    prisma.booking.findMany<{
      select: { id: true; startTime: true; endTime: true; eventTypeId: true; title: true; userId: true };
    }>
  );
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const createMockBookingResult = (
    overrides: Partial<{
      id: number;
      startTime: Date;
      endTime: Date;
      eventTypeId: number | null;
      title: string;
      userId: number | null;
    }> = {}
  ) => ({
    id: 1,
    startTime: startOfTomorrow.set("hour", 10).toDate(),
    endTime: startOfTomorrow.set("hour", 11).toDate(),
    eventTypeId: 1,
    title: "Test Booking",
    userId: 1,
    ...overrides,
  });

  it("should return empty array when no booking or duration limits are provided", async () => {
    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimesForLimitChecks({
      userIds: [1, 2, 3],
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: null,
      durationLimits: null,
    });

    expect(busyTimes).toEqual([]);
    expect(prisma.booking.findMany).not.toHaveBeenCalled();
  });

  it("should return empty array when userIds is empty", async () => {
    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimesForLimitChecks({
      userIds: [],
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: { PER_DAY: 5 },
    });

    expect(busyTimes).toEqual([]);
  });

  it("should fetch bookings for a single user with booking limits", async () => {
    const mockBooking = createMockBookingResult();
    findLimitBookings.mockResolvedValue([mockBooking]);

    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimesForLimitChecks({
      userIds: [1],
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: { PER_DAY: 5 },
    });

    expect(busyTimes).toHaveLength(1);
    expect(busyTimes[0]).toEqual(
      expect.objectContaining({
        start: mockBooking.startTime,
        end: mockBooking.endTime,
        title: mockBooking.title,
        source: `eventType-${mockBooking.eventTypeId}-booking-${mockBooking.id}`,
        userId: mockBooking.userId,
      })
    );
    expect(prisma.booking.findMany).toHaveBeenCalledTimes(1);
  });

  it("should fetch bookings for multiple users with duration limits", async () => {
    const mockBookings = [
      createMockBookingResult({ id: 1, userId: 1 }),
      createMockBookingResult({
        id: 2,
        userId: 2,
        startTime: startOfTomorrow.set("hour", 14).toDate(),
        endTime: startOfTomorrow.set("hour", 15).toDate(),
      }),
    ];
    findLimitBookings.mockResolvedValue(mockBookings);

    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimesForLimitChecks({
      userIds: [1, 2],
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      durationLimits: { PER_DAY: 120 },
    });

    expect(busyTimes).toHaveLength(2);
    expect(busyTimes[0].userId).toBe(1);
    expect(busyTimes[1].userId).toBe(2);
  });

  it("should batch queries when userIds exceeds batch size (50)", async () => {
    const userIds = Array.from({ length: 75 }, (_, i) => i + 1);
    const mockBookings = [createMockBookingResult()];
    findLimitBookings.mockResolvedValue(mockBookings);

    const busyTimesService = getBusyTimesService();
    await busyTimesService.getBusyTimesForLimitChecks({
      userIds,
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: { PER_DAY: 5 },
    });

    // Should be called twice: once for first 50 users, once for remaining 25
    expect(prisma.booking.findMany).toHaveBeenCalledTimes(2);
  });

  it("should batch queries correctly for exactly 100 users (2 full batches)", async () => {
    const userIds = Array.from({ length: 100 }, (_, i) => i + 1);
    findLimitBookings.mockResolvedValue([]);

    const busyTimesService = getBusyTimesService();
    await busyTimesService.getBusyTimesForLimitChecks({
      userIds,
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: { PER_WEEK: 10 },
    });

    expect(prisma.booking.findMany).toHaveBeenCalledTimes(2);
  });

  it("should batch queries correctly for 150 users (3 batches)", async () => {
    const userIds = Array.from({ length: 150 }, (_, i) => i + 1);
    findLimitBookings.mockResolvedValue([]);

    const busyTimesService = getBusyTimesService();
    await busyTimesService.getBusyTimesForLimitChecks({
      userIds,
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: { PER_MONTH: 20 },
    });

    expect(prisma.booking.findMany).toHaveBeenCalledTimes(3);
  });

  it("should merge results from multiple batches correctly", async () => {
    const userIds = Array.from({ length: 75 }, (_, i) => i + 1);

    // First batch returns 2 bookings, second batch returns 1 booking
    findLimitBookings
      .mockResolvedValueOnce([
        createMockBookingResult({ id: 1, userId: 1 }),
        createMockBookingResult({ id: 2, userId: 25 }),
      ])
      .mockResolvedValueOnce([createMockBookingResult({ id: 3, userId: 60 })]);

    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimesForLimitChecks({
      userIds,
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: { PER_DAY: 5 },
    });

    expect(busyTimes).toHaveLength(3);
    expect(busyTimes.map((b) => b.userId)).toEqual([1, 25, 60]);
  });

  it("should exclude rescheduleUid from results", async () => {
    const mockBooking = createMockBookingResult();
    findLimitBookings.mockResolvedValue([mockBooking]);

    const busyTimesService = getBusyTimesService();
    await busyTimesService.getBusyTimesForLimitChecks({
      userIds: [1],
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      rescheduleUid: "existing-booking-uid",
      bookingLimits: { PER_DAY: 5 },
    });

    // Verify the query was called (the actual exclusion happens in the Prisma query)
    expect(prisma.booking.findMany).toHaveBeenCalledTimes(1);
  });

  it("should handle both booking and duration limits together", async () => {
    const mockBooking = createMockBookingResult();
    findLimitBookings.mockResolvedValue([mockBooking]);

    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimesForLimitChecks({
      userIds: [1],
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: { PER_DAY: 5 },
      durationLimits: { PER_DAY: 120 },
    });

    expect(busyTimes).toHaveLength(1);
    expect(prisma.booking.findMany).toHaveBeenCalledTimes(1);
  });

  it("should handle null eventTypeId in booking results", async () => {
    const mockBooking = createMockBookingResult({ eventTypeId: null });
    findLimitBookings.mockResolvedValue([mockBooking]);

    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimesForLimitChecks({
      userIds: [1],
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: { PER_DAY: 5 },
    });

    expect(busyTimes).toHaveLength(1);
    expect(busyTimes[0].source).toBe(`eventType-null-booking-${mockBooking.id}`);
  });

  it("should handle null userId in booking results", async () => {
    const mockBooking = createMockBookingResult({ userId: null });
    findLimitBookings.mockResolvedValue([mockBooking]);

    const busyTimesService = getBusyTimesService();
    const busyTimes = await busyTimesService.getBusyTimesForLimitChecks({
      userIds: [1],
      eventTypeId: 1,
      startDate: startOfTomorrow.format(),
      endDate: startOfTomorrow.endOf("day").format(),
      bookingLimits: { PER_DAY: 5 },
    });

    expect(busyTimes).toHaveLength(1);
    expect(busyTimes[0].userId).toBeNull();
  });
});
