import { EventTypeRepository } from "@calcom/features/eventtypes/repositories/eventTypeRepository";
import type { PrismaClient } from "@calcom/prisma";
import type { NextApiRequest, NextApiResponse } from "next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isAvailableHandler } from "./isAvailable.handler";
import { AvailableSlotsService, type IAvailableSlotsService } from "./util";

// We want to test that the UID cookie set by reserveSlotHandler is configured with the correct
// SameSite and Secure attributes depending on the environment (http vs https).
// reserveSlotHandler relies on WEBAPP_URL being evaluated at import time, so we need to reset modules
// between tests after tweaking process.env to simulate different deployment environments.
//
// The handler also calls into Prisma and the SelectedSlotRepository, so we stub those parts out.

// We alias the module path once we know WEBAPP_URL has been configured.
const dynamicImportHandler = async () => await import("./reserveSlot.handler");

// The repository instance method is used to check for an existing reservation by someone else.
// To keep this unit test isolated from the database layer, we stub this to always resolve falsey.
vi.mock("@calcom/features/selectedSlots/repositories/PrismaSelectedSlotRepository", () => ({
  PrismaSelectedSlotRepository: vi.fn().mockImplementation(function () {
    return {
      findReservedByOthers: vi.fn().mockResolvedValue(null),
    };
  }),
}));

// A tiny helper to build a canned handler context with stubbed Prisma methods.
const buildContext = () => {
  const prismaStub = {
    eventType: {
      // Return a minimal event type that will exercise the happy path.
      findUnique: vi.fn().mockResolvedValue({ users: [{ id: 1 }], seatsPerTimeSlot: null }),
    },
    booking: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    selectedSlots: {
      upsert: vi.fn().mockResolvedValue(null),
    },
  } as unknown as PrismaClient;

  // Capture header values to assert on.
  let cookieHeaderValue: string | null = null;
  const resStub = {
    setHeader: vi.fn((_name: string, value: string) => {
      cookieHeaderValue = value;
    }),
  };

  const reqStub = {
    cookies: {},
  };

  return {
    prismaStub,
    resStub: resStub as unknown as NextApiResponse,
    reqStub: reqStub as NextApiRequest,
    getCookieHeader: () => cookieHeaderValue,
  };
};

describe("reserveSlotHandler cookie settings", () => {
  it.each([
    { nexusCollectiveServiceId: "b89a4267-044c-4cc1-99da-6f73d336ffc8" },
    { nexusHostless: true, nexusBookingPaused: true },
    { nexusBookingPaused: true },
  ])("keeps %j out of public schedule, availability and holds", async (metadata) => {
    const { reserveSlotHandler } = await dynamicImportHandler();
    const upsert = vi.fn();
    const record = {
      id: 1,
      hosts: [],
      users: [],
      rrSegmentQueryValue: null,
      metadata,
    };
    const prisma = {
      eventType: { findUnique: vi.fn().mockResolvedValue(record) },
      selectedSlots: { upsert },
    } as unknown as PrismaClient;
    const start = "2030-01-07T16:00:00.000Z";
    const end = "2030-01-07T16:30:00.000Z";
    const slots = new AvailableSlotsService({
      eventTypeRepo: new EventTypeRepository(prisma),
    } as IAvailableSlotsService);
    await expect(
      slots._getAvailableSlots({
        input: { eventTypeId: 1, startTime: start, endTime: end, isTeamEvent: true },
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      isAvailableHandler({
        ctx: { prisma },
        input: { eventTypeId: 1, slots: [{ utcStartIso: start, utcEndIso: end }] },
      })
    ).rejects.toMatchObject({ statusCode: 404 });
    await expect(
      reserveSlotHandler({
        ctx: { prisma },
        input: { eventTypeId: 1, slotUtcStartDate: start, slotUtcEndDate: end },
      })
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(upsert).not.toHaveBeenCalled();
  });

  afterEach(() => {
    // Reset the module registry and restore the WEBAPP_URL between tests.
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  it("sets SameSite=None and Secure when WEBAPP_URL is https", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEBAPP_URL", "https://example.com");
    vi.resetModules();
    const { reserveSlotHandler } = await dynamicImportHandler();
    const { prismaStub, reqStub, resStub, getCookieHeader } = buildContext();
    await reserveSlotHandler({
      ctx: { prisma: prismaStub, req: reqStub, res: resStub },
      input: {
        slotUtcStartDate: new Date().toISOString(),
        slotUtcEndDate: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        eventTypeId: 1,
        _isDryRun: false,
      },
    });
    const cookie = getCookieHeader();
    expect(cookie).toMatch(/SameSite=None/);
    expect(cookie).toMatch(/Secure/);
  });

  it("falls back to SameSite=Lax and no Secure for http WEBAPP_URL", async () => {
    vi.stubEnv("NEXT_PUBLIC_WEBAPP_URL", "http://localhost:3000");
    vi.resetModules();
    const { reserveSlotHandler } = await dynamicImportHandler();
    const { prismaStub, reqStub, resStub, getCookieHeader } = buildContext();
    await reserveSlotHandler({
      ctx: { prisma: prismaStub, req: reqStub, res: resStub },
      input: {
        slotUtcStartDate: new Date().toISOString(),
        slotUtcEndDate: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        eventTypeId: 1,
        _isDryRun: false,
      },
    });
    const cookie = getCookieHeader();
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).not.toMatch(/Secure/);
  });
});
