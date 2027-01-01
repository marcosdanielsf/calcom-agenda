import { describe, it, expect, vi } from "vitest";

import type { PrismaClient } from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";
import { createHandler } from "./create.handler";
import { ZCreateInputSchema } from "./create.schema";
import { updateHandler } from "./update.handler";
import { ZUpdateInputSchema } from "./update.schema";

describe("update.handler", () => {
  describe("server-owned service calendar binding", () => {
    const uuid = "b89a4267-044c-4cc1-99da-6f73d336ffc8";
    const user = {
      id: 42,
      username: "example",
      profile: { id: null },
      userLevelSelectedCalendars: [],
      organizationId: null,
      email: "operator@example.com",
      locale: "en",
    };
    const error = { code: "FORBIDDEN", message: "agenda_service_calendar_managed" };

    it.each([
      null,
      {},
      undefined,
    ])("does not modify a managed calendar with metadata %s", async (metadata) => {
      const update = vi.fn();
      const findUniqueOrThrow = vi.fn().mockResolvedValue({ metadata: { nexusCollectiveServiceId: uuid } });
      const prisma = { eventType: { findUniqueOrThrow, update } } as unknown as PrismaClient;
      await expect(
        updateHandler({
          ctx: { user, prisma },
          input: ZUpdateInputSchema.parse({ id: 1, metadata, hidden: false }),
        })
      ).rejects.toMatchObject(error);
      expect(findUniqueOrThrow).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 1 },
          select: expect.objectContaining({ metadata: true }),
        })
      );
      expect(update).not.toHaveBeenCalled();
    });

    it.each([
      "nexusCollectiveServiceId",
      "nexusCollectivePageId",
    ])("refuses %s from generic create or update", async (key) => {
      const metadata = { [key]: uuid };
      const findUniqueOrThrow = vi.fn();
      const create = vi.fn();
      const prisma = { eventType: { findUniqueOrThrow, create } } as unknown as PrismaClient;
      await expect(
        updateHandler({
          ctx: { user, prisma },
          input: ZUpdateInputSchema.parse({ id: 1, metadata }),
        })
      ).rejects.toMatchObject(error);
      await expect(
        createHandler({
          ctx: {
            user: { ...user, role: "USER", organization: { isOrgAdmin: false }, metadata: null },
            prisma,
          },
          input: ZCreateInputSchema.parse({ title: "Ordinary", slug: "ordinary", length: 30, metadata }),
        })
      ).rejects.toMatchObject(error);
      expect(findUniqueOrThrow).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    });
  });

  describe("bookingFields null to Prisma.DbNull transformation", () => {
    function transformBookingFields(
      bookingFields: null | undefined | Prisma.InputJsonValue
    ): typeof Prisma.DbNull | Prisma.InputJsonValue | undefined {
      return bookingFields === null ? Prisma.DbNull : (bookingFields as Prisma.InputJsonValue | undefined);
    }

    it("should convert null to Prisma.DbNull", () => {
      const result = transformBookingFields(null);
      expect(result).toBe(Prisma.DbNull);
    });

    it("should pass through undefined as-is", () => {
      const result = transformBookingFields(undefined);
      expect(result).toBeUndefined();
    });

    it("should pass through an array of booking fields as-is", () => {
      const bookingFieldsArray = [
        {
          name: "email",
          type: "email",
          label: "Email",
          required: true,
          hidden: false,
        },
        {
          name: "name",
          type: "name",
          label: "Name",
          required: true,
          hidden: false,
        },
      ];

      const result = transformBookingFields(bookingFieldsArray);
      expect(result).toEqual(bookingFieldsArray);
    });

    it("should pass through an empty array as-is", () => {
      const result = transformBookingFields([]);
      expect(result).toEqual([]);
    });

    it("should distinguish between null and empty array", () => {
      const nullResult = transformBookingFields(null);
      const emptyArrayResult = transformBookingFields([]);

      expect(nullResult).toBe(Prisma.DbNull);
      expect(emptyArrayResult).toEqual([]);
      expect(nullResult).not.toEqual(emptyArrayResult);
    });
  });
});
