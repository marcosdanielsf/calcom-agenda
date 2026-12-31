import getAllUserBookings from "@calcom/features/bookings/lib/getAllUserBookings";
import { PermissionCheckService } from "@calcom/features/membership/permissionCheckService";
import type { DB } from "@calcom/kysely";
import type { PrismaClient } from "@calcom/prisma";
import type { Kysely } from "kysely";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getBookings, getHandler } from "./get.handler";

vi.mock("@calcom/features/bookings/lib/getAllUserBookings");
vi.mock("@calcom/kysely", () => ({
  default: {
    selectFrom: vi.fn(),
    executeQuery: vi.fn(),
  },
}));
vi.mock("@calcom/lib/logger", () => ({
  default: {
    getSubLogger: () => ({
      debug: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
    }),
  },
}));

describe("getHandler", () => {
  const mockUser = {
    id: 1,
    email: "user@example.com",
    name: "Test User",
    profile: {
      organizationId: null,
    },
  };

  const mockPrisma = {} as unknown as PrismaClient;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should return bookings successfully", async () => {
    const mockBookings = [
      {
        id: 1,
        uid: "booking-1",
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        rescheduler: null,
        eventType: {
          recurringEvent: null,
          eventTypeColor: null,
          price: 0,
          currency: "usd",
          metadata: {},
        },
      },
    ] as any;

    vi.mocked(getAllUserBookings).mockResolvedValue({
      bookings: mockBookings,
      recurringInfo: [],
      totalCount: 1,
    });

    const result = await getHandler({
      ctx: {
        user: mockUser as any,
        prisma: mockPrisma,
      },
      input: {
        filters: {},
        limit: 10,
        offset: 0,
      },
    });

    expect(result.bookings).toEqual(mockBookings);
    expect(result.totalCount).toBe(1);
    expect(getAllUserBookings).toHaveBeenCalledWith(
      expect.objectContaining({
        ctx: expect.objectContaining({
          user: expect.objectContaining({
            id: mockUser.id,
            email: mockUser.email,
            orgId: null,
          }),
        }),
        filters: {},
        take: 10,
        skip: 0,
        bookingListingByStatus: ["upcoming"],
      })
    );
  });
});

describe("getBookings - stub PermissionCheckService behavior", () => {
  const mockUser = {
    id: 1,
    email: "user@example.com",
    orgId: null,
  };

  const mockPrisma = {
    membership: {
      findMany: vi.fn(),
    },
    user: {
      findMany: vi.fn(),
    },
    eventType: {
      findMany: vi.fn(),
    },
    booking: {
      findUnique: vi.fn(),
      groupBy: vi.fn(),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
  } as unknown as PrismaClient;

  const createMockKysely = () => {
    const mockQueryBuilder = {
      select: vi.fn((arg?: unknown) => {
        if (typeof arg === "function") {
          return mockQueryBuilder;
        }
        return mockQueryBuilder;
      }),
      selectAll: vi.fn(() => mockQueryBuilder),
      where: vi.fn(() => mockQueryBuilder),
      innerJoin: vi.fn(() => mockQueryBuilder),
      union: vi.fn(() => mockQueryBuilder),
      unionAll: vi.fn(() => mockQueryBuilder),
      distinct: vi.fn(() => mockQueryBuilder),
      as: vi.fn(() => mockQueryBuilder),
      $if: vi.fn(() => mockQueryBuilder),
      orderBy: vi.fn(() => mockQueryBuilder),
      limit: vi.fn(() => mockQueryBuilder),
      offset: vi.fn(() => mockQueryBuilder),
      compile: vi.fn(() => ({ sql: "SELECT * FROM bookings" })),
      executeTakeFirst: vi.fn().mockResolvedValue({ bookingCount: 0 }),
      execute: vi.fn().mockResolvedValue([]),
    };

    return {
      selectFrom: vi.fn(() => mockQueryBuilder),
      executeQuery: vi.fn().mockResolvedValue({ rows: [] }),
      _mockQueryBuilder: mockQueryBuilder,
    } as unknown as Kysely<DB> & { _mockQueryBuilder: typeof mockQueryBuilder };
  };

  let mockKysely: ReturnType<typeof createMockKysely>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(PermissionCheckService.prototype, "getTeamIdsWithPermission").mockResolvedValue([]);
    mockKysely = createMockKysely();
  });

  it("should allow access when filtering by own userId", async () => {
    mockPrisma.user.findMany = vi.fn((args: { where?: { id?: { in?: number[] } } }) => {
      if (args?.where?.id?.in?.includes(1)) {
        return Promise.resolve([{ id: 1, email: "user@example.com" }]) as ReturnType<
          typeof mockPrisma.user.findMany
        >;
      }
      return Promise.resolve([]) as ReturnType<typeof mockPrisma.user.findMany>;
    }) as unknown as typeof mockPrisma.user.findMany;
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.booking.groupBy = vi.fn().mockResolvedValue([]);

    await expect(
      getBookings({
        user: mockUser,
        prisma: mockPrisma,
        kysely: mockKysely as unknown as Kysely<DB>,
        bookingListingByStatus: ["upcoming"],
        filters: {
          userIds: [1],
        },
        take: 10,
        skip: 0,
      })
    ).resolves.not.toThrow();
  });

  it.each([
    [true, false, "IS DISTINCT FROM 'aluguel'"],
    [false, true, "= 'aluguel'"],
    [false, false, "NOT "],
  ] as const)("applies service %s and rental %s before pagination", async (nexusService, nexusRental, predicate) => {
    mockPrisma.user.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);
    await getBookings({
      user: mockUser,
      prisma: mockPrisma,
      kysely: mockKysely,
      bookingListingByStatus: ["upcoming"],
      filters: { nexusResponsibleOnly: true, userIds: [1], nexusService, nexusRental },
      take: 10,
      skip: 0,
    });
    const clauses = mockKysely._mockQueryBuilder.where.mock.calls.flatMap((args: unknown[]) => {
      const filter = args[0];
      if (
        !filter ||
        typeof filter !== "object" ||
        !("toOperationNode" in filter) ||
        typeof filter.toOperationNode !== "function"
      )
        return [];
      return [JSON.stringify(filter.toOperationNode())];
    });
    const category = clauses.find((clause) => clause.includes("nexusCollectiveServiceId"));
    expect(category).toContain(predicate);
    if (!nexusService && !nexusRental) expect(category).not.toContain("nexusServiceTipo");
  });

  it("restricts Nexus responsible filtering to Booking.userId without attendee branches", async () => {
    mockPrisma.user.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);

    await getBookings({
      user: mockUser,
      prisma: mockPrisma,
      kysely: mockKysely,
      bookingListingByStatus: ["upcoming"],
      filters: { nexusResponsibleOnly: true, userIds: [1] },
      take: 10,
      skip: 0,
    });

    expect(mockKysely._mockQueryBuilder.where).toHaveBeenCalledWith("Booking.userId", "=", 1);
    expect(mockKysely._mockQueryBuilder.innerJoin).not.toHaveBeenCalled();
    expect(mockKysely._mockQueryBuilder.executeTakeFirst).toHaveBeenCalledOnce();
  });

  it("rejects a Nexus responsible userId outside the booking permission scope", async () => {
    mockPrisma.user.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);

    await expect(
      getBookings({
        user: mockUser,
        prisma: mockPrisma,
        kysely: mockKysely,
        bookingListingByStatus: ["upcoming"],
        filters: { nexusResponsibleOnly: true, userIds: [999] },
        take: 10,
        skip: 0,
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mockKysely.executeQuery).not.toHaveBeenCalled();
  });

  it("lets a group member without booking.read see only their own bookings", async () => {
    mockPrisma.membership.findMany = vi.fn().mockResolvedValue([{ teamId: 8 }]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);

    await getBookings({
      user: mockUser,
      prisma: mockPrisma,
      kysely: mockKysely,
      bookingListingByStatus: ["upcoming"],
      filters: { nexusResponsibleOnly: true, teamIds: [8] },
      take: 10,
      skip: 0,
    });

    expect(mockKysely._mockQueryBuilder.where).toHaveBeenCalledWith("Booking.userId", "=", 1);
    expect(mockKysely._mockQueryBuilder.innerJoin).not.toHaveBeenCalled();
    expect(mockKysely._mockQueryBuilder.executeTakeFirst).toHaveBeenCalledOnce();
  });

  it("does not let a group member without booking.read select another responsible user", async () => {
    mockPrisma.membership.findMany = vi.fn().mockResolvedValue([{ teamId: 8 }]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);

    await expect(
      getBookings({
        user: mockUser,
        prisma: mockPrisma,
        kysely: mockKysely,
        bookingListingByStatus: ["upcoming"],
        filters: { nexusResponsibleOnly: true, teamIds: [8], userIds: [2] },
        take: 10,
        skip: 0,
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(mockKysely.executeQuery).not.toHaveBeenCalled();
  });

  it("includes readable group bookings without exposing another user's personal bookings", async () => {
    vi.spyOn(PermissionCheckService.prototype, "getTeamIdsWithPermission").mockResolvedValue([8]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);

    await getBookings({
      user: mockUser,
      prisma: mockPrisma,
      kysely: mockKysely,
      bookingListingByStatus: ["upcoming"],
      filters: { nexusResponsibleOnly: true },
      take: 10,
      skip: 0,
    });

    expect(mockKysely._mockQueryBuilder.where).toHaveBeenCalledWith("Booking.userId", "=", 1);
    expect(mockKysely._mockQueryBuilder.where).toHaveBeenCalledWith(
      "Booking.eventTypeId",
      "in",
      expect.any(Function)
    );
    expect(mockKysely._mockQueryBuilder.unionAll).toHaveBeenCalled();
    expect(mockKysely._mockQueryBuilder.executeTakeFirst).toHaveBeenCalledOnce();
  });

  it("keeps the authorized group when a second selected group only allows personal bookings", async () => {
    vi.spyOn(PermissionCheckService.prototype, "getTeamIdsWithPermission").mockResolvedValue([8]);
    mockPrisma.membership.findMany = vi.fn().mockResolvedValue([{ teamId: 9 }]);
    mockPrisma.user.findMany = vi.fn().mockResolvedValue([{ id: 2 }]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);

    await getBookings({
      user: mockUser,
      prisma: mockPrisma,
      kysely: mockKysely,
      bookingListingByStatus: ["upcoming"],
      filters: { nexusResponsibleOnly: true, teamIds: [8, 9], userIds: [2] },
      take: 10,
      skip: 0,
    });

    expect(mockKysely._mockQueryBuilder.where).toHaveBeenCalledWith("Booking.userId", "in", [2]);
    expect(mockKysely._mockQueryBuilder.where).toHaveBeenCalledWith(
      "Booking.eventTypeId",
      "in",
      expect.any(Function)
    );
    expect(mockKysely._mockQueryBuilder.where).not.toHaveBeenCalledWith("Booking.userId", "=", 1);
  });

  it("should throw BAD_REQUEST when filtering by non-existent userIds", async () => {
    mockPrisma.user.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.booking.groupBy = vi.fn().mockResolvedValue([]);

    await expect(
      getBookings({
        user: mockUser,
        prisma: mockPrisma,
        kysely: mockKysely as unknown as Kysely<DB>,
        bookingListingByStatus: ["upcoming"],
        filters: {
          userIds: [4],
        },
        take: 10,
        skip: 0,
      })
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "The requested users do not exist.",
    });
  });

  it("should execute query via kysely when no userIds filter is provided", async () => {
    mockPrisma.user.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.booking.groupBy = vi.fn().mockResolvedValue([]);

    await getBookings({
      user: mockUser,
      prisma: mockPrisma,
      kysely: mockKysely as unknown as Kysely<DB>,
      bookingListingByStatus: ["upcoming"],
      filters: {},
      take: 10,
      skip: 0,
    });

    expect(
      (mockKysely as unknown as { executeQuery: ReturnType<typeof vi.fn> }).executeQuery
    ).toHaveBeenCalled();
  });

  it("should NOT fetch user IDs when no userIds filter is provided", async () => {
    mockPrisma.user.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.eventType.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.booking.groupBy = vi.fn().mockResolvedValue([]);

    await getBookings({
      user: mockUser,
      prisma: mockPrisma,
      kysely: mockKysely as unknown as Kysely<DB>,
      bookingListingByStatus: ["upcoming"],
      filters: {},
      take: 10,
      skip: 0,
    });

    expect(mockPrisma.user.findMany).not.toHaveBeenCalled();
  });

  it("should use unionAll for combining booking queries", async () => {
    mockPrisma.user.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.booking.groupBy = vi.fn().mockResolvedValue([]);

    await getBookings({
      user: mockUser,
      prisma: mockPrisma,
      kysely: mockKysely as unknown as Kysely<DB>,
      bookingListingByStatus: ["upcoming"],
      filters: {},
      take: 10,
      skip: 0,
    });

    expect(mockKysely._mockQueryBuilder.unionAll).toHaveBeenCalled();
  });

  it("should apply DISTINCT on the outer select", async () => {
    mockPrisma.user.findMany = vi.fn().mockResolvedValue([]);
    mockPrisma.booking.groupBy = vi.fn().mockResolvedValue([]);

    await getBookings({
      user: mockUser,
      prisma: mockPrisma,
      kysely: mockKysely as unknown as Kysely<DB>,
      bookingListingByStatus: ["upcoming"],
      filters: {},
      take: 10,
      skip: 0,
    });

    expect(mockKysely._mockQueryBuilder.distinct).toHaveBeenCalled();
  });
});
