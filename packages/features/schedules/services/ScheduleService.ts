import type { UserFromSession } from "@calcom/features/auth/lib/userFromSessionUtils";
import { getAvailabilityFromSchedule } from "@calcom/lib/availability";
import { timeZoneSchema } from "@calcom/lib/dayjs/timeZone.schema";
import { hasEditPermissionForUserID } from "@calcom/lib/hasEditPermissionForUser";
import { HttpError } from "@calcom/lib/http-error";
import { transformScheduleToAvailabilityForAtom } from "@calcom/lib/schedules/transformers/for-atom";
import type { PrismaClient } from "@calcom/prisma";
import { z } from "zod";
import { scheduleVersion } from "./scheduleVersion";

export const ZUpdateInputSchema = z.object({
  scheduleId: z.number(),
  timeZone: timeZoneSchema.optional(),
  name: z.string().trim().min(1, "Schedule name cannot be empty").optional(),
  isDefault: z.boolean().optional(),
  expectedDefaultId: z.number().int().positive().nullable().optional(),
  expectedVersion: z.string().length(64).optional(),
  schedule: z
    .array(
      z.array(
        z.object({
          start: z.date(),
          end: z.date(),
        })
      )
    )
    .optional(),
  dateOverrides: z
    .array(
      z.object({
        start: z.date(),
        end: z.date(),
      })
    )
    .optional(),
});

export type TUpdateInputSchema = z.infer<typeof ZUpdateInputSchema>;

interface IUpdateScheduleOptions {
  input: TUpdateInputSchema;
  user: Pick<NonNullable<UserFromSession>, "id" | "defaultScheduleId" | "timeZone">;
}

export type UpdateScheduleResponse = Awaited<ReturnType<ScheduleService["update"]>>;

export class ScheduleService {
  constructor(private prisma: PrismaClient) {}

  static normalizeSchedule(input: Pick<TUpdateInputSchema, "schedule" | "dateOverrides">) {
    const normalizeRange = ({ start, end }: { start: Date; end: Date }) => {
      const nextMidnight = new Date(start);
      nextMidnight.setUTCHours(24, 0, 0, 0);
      if (end.getTime() !== nextMidnight.getTime()) return { start, end };
      const lastMinute = new Date(start);
      lastMinute.setUTCHours(23, 59, 0, 0);
      return { start, end: lastMinute };
    };
    const weekly = input.schedule?.map((day) => day.map(normalizeRange));
    const overrides = input.dateOverrides?.map(normalizeRange);
    const minutes = (date: Date) => date.getUTCHours() * 60 + date.getUTCMinutes();
    const validateRanges = (ranges: { start: Date; end: Date }[]) => {
      const ordered = ranges
        .map(({ start, end }) => ({ start: minutes(start), end: minutes(end) }))
        .sort((a, b) => a.start - b.start);
      if (
        ordered.some(
          (range, index) => range.start >= range.end || (index > 0 && range.start < ordered[index - 1].end)
        )
      )
        throw new HttpError({ statusCode: 400, message: "Overlapping or invalid hours" });
    };
    if (weekly) {
      if (weekly.length !== 7) throw new HttpError({ statusCode: 400, message: "Invalid week" });
      weekly.forEach(validateRanges);
    }
    if (overrides) {
      const byDate = new Map<string, { start: Date; end: Date }[]>();
      for (const range of overrides) {
        const date = range.start.toISOString().slice(0, 10);
        if (range.end.toISOString().slice(0, 10) !== date)
          throw new HttpError({ statusCode: 400, message: "Invalid override date" });
        const ranges = byDate.get(date) ?? [];
        ranges.push(range);
        byDate.set(date, ranges);
      }
      for (const ranges of Array.from(byDate.values())) {
        if (ranges.length === 1 && minutes(ranges[0].start) === 0 && minutes(ranges[0].end) === 0) continue;
        validateRanges(ranges);
      }
    }
    return { weekly, overrides };
  }

  async update({ input, user }: IUpdateScheduleOptions) {
    const { weekly, overrides } = ScheduleService.normalizeSchedule(input);
    // Weekly rules and date overrides are independent. An empty array clears just
    // that part of the schedule, while an omitted field preserves existing rows.
    const availability = [
      ...getAvailabilityFromSchedule(weekly ?? []),
      ...(overrides ?? []).map(({ start, end }) => ({
        date: start,
        startTime: start,
        endTime: end,
        days: [],
      })),
    ];
    const replaceHours = input.schedule !== undefined || input.dateOverrides !== undefined;

    // Not able to update the schedule with userId where clause, so fetch schedule separately and then validate
    // Bug: https://github.com/prisma/prisma/issues/7290
    const userSchedule = await this.prisma.schedule.findUnique({
      where: {
        id: input.scheduleId,
      },
      select: {
        userId: true,
        name: true,
        id: true,
      },
    });

    if (!userSchedule) {
      throw new HttpError({
        statusCode: 401,
        message: "Unauthorized",
      });
    }

    if (userSchedule?.userId !== user.id) {
      const hasEditPermission = await hasEditPermissionForUserID({
        ctx: {
          user,
        },
        input: { memberId: userSchedule.userId },
      });
      if (!hasEditPermission) {
        throw new HttpError({
          statusCode: 401,
          message: "Unauthorized",
        });
      }
    }

    if (input.isDefault && userSchedule.userId !== user.id) {
      throw new HttpError({ statusCode: 403, message: "Forbidden" });
    }
    const schedule = await this.prisma.$transaction(
      async (tx) => {
        // Lock the owner first so two edits cannot both pass the same version check.
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userSchedule.userId} FOR UPDATE`;
        // API v2 atoms still omit the version; the web editor supplies it for stale-write protection.
        if (input.expectedVersion) {
          const current = await tx.schedule.findUnique({
            where: { id: input.scheduleId, userId: userSchedule.userId },
            select: { id: true, name: true, timeZone: true, availability: true },
          });
          if (!current || scheduleVersion(current) !== input.expectedVersion)
            throw new HttpError({ statusCode: 409, message: "Schedule changed" });
        }
        if (input.isDefault) {
          const promotion = await tx.user.updateMany({
            where: {
              id: user.id,
              defaultScheduleId:
                input.expectedDefaultId === undefined ? user.defaultScheduleId : input.expectedDefaultId,
            },
            data: { defaultScheduleId: input.scheduleId },
          });
          if (promotion.count !== 1)
            throw new HttpError({ statusCode: 409, message: "Default schedule changed" });
        }
        return tx.schedule.update({
          where: { id: input.scheduleId, userId: userSchedule.userId },
          data: {
            timeZone: input.timeZone,
            name: input.name,
            availability: replaceHours
              ? {
                  deleteMany: {
                    scheduleId: input.scheduleId,
                    ...(input.schedule === undefined && { date: { not: null } }),
                    ...(input.dateOverrides === undefined && { date: null }),
                  },
                  createMany: { data: availability },
                }
              : undefined,
          },
          select: {
            id: true,
            userId: true,
            name: true,
            availability: true,
            timeZone: true,
            eventType: {
              select: {
                id: true,
                eventName: true,
              },
            },
          },
        });
      },
      input.isDefault ? { isolationLevel: "Serializable" } : undefined
    );

    const userAvailability = transformScheduleToAvailabilityForAtom(schedule);

    return {
      schedule,
      version: scheduleVersion(schedule),
      availability: userAvailability,
      timeZone: schedule.timeZone || user.timeZone,
      isDefault: Boolean(input.isDefault) || user.defaultScheduleId === schedule.id,
      prevDefaultId: user.defaultScheduleId,
      currentDefaultId: input.isDefault ? schedule.id : user.defaultScheduleId,
    };
  }
}

export const updateSchedule = async ({
  input,
  user,
  prisma,
}: IUpdateScheduleOptions & { prisma: PrismaClient }) => {
  const service = new ScheduleService(prisma);
  return service.update({ input, user });
};
