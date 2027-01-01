import { ScheduleService } from "@calcom/features/schedules/services/ScheduleService";
import { DEFAULT_SCHEDULE, getAvailabilityFromSchedule } from "@calcom/lib/availability";
import { HttpError } from "@calcom/lib/http-error";
import { prisma } from "@calcom/prisma";
import type { Prisma } from "@calcom/prisma/client";
import { TRPCError } from "@trpc/server";
import type { TrpcSessionUser } from "../../../../types";
import type { TCreateInputSchema } from "./create.schema";

type CreateOptions = {
  ctx: {
    user: Pick<NonNullable<TrpcSessionUser>, "id" | "timeZone" | "defaultScheduleId">;
  };
  input: TCreateInputSchema;
};

export type CreateScheduleHandlerReturn = Awaited<ReturnType<typeof createHandler>>;

export const createHandler = async ({ input, ctx }: CreateOptions) => {
  const { user } = ctx;
  if (input.eventTypeId) {
    const eventType = await prisma.eventType.findUnique({
      where: {
        id: input.eventTypeId,
      },
      select: {
        userId: true,
      },
    });
    if (!eventType || eventType.userId !== user.id) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "You are not authorized to create a schedule for this event type",
      });
    }
  }
  const data: Prisma.ScheduleCreateInput = {
    name: input.name,
    user: {
      connect: {
        id: user.id,
      },
    },
    // If an eventTypeId is provided then connect the new schedule to that event type
    ...(input.eventTypeId && { eventType: { connect: { id: input.eventTypeId } } }),
  };

  let availability: ReturnType<typeof getAvailabilityFromSchedule>;
  try {
    const { weekly } = ScheduleService.normalizeSchedule({ schedule: input.schedule });
    availability = getAvailabilityFromSchedule(weekly ?? DEFAULT_SCHEDULE);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode === 400) {
      throw new TRPCError({ code: "BAD_REQUEST", message: error.message });
    }
    throw error;
  }
  data.availability = {
    createMany: {
      data: availability.map((schedule) => ({
        days: schedule.days,
        startTime: schedule.startTime,
        endTime: schedule.endTime,
      })),
    },
  };

  data.timeZone = user.timeZone;

  return prisma.$transaction(async (tx) => {
    const schedule = await tx.schedule.create({ data });
    if (!user.defaultScheduleId) {
      await tx.user.updateMany({
        where: { id: user.id, defaultScheduleId: null },
        data: { defaultScheduleId: schedule.id },
      });
    }
    return { schedule };
  });
};
