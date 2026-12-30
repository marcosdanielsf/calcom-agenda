import { prisma } from "@calcom/prisma";
import { TRPCError } from "@trpc/server";
import type { TrpcSessionUser } from "../../../../types";
import type { TBulkUpdateToDefaultAvailabilityInputSchema } from "./bulkUpdateDefaultAvailability.schema";

export const listPersonalCalendars = (userId: number) =>
  prisma.eventType.findMany({
    where: { userId, teamId: null, parentId: null },
    select: { id: true, title: true, scheduleId: true },
    orderBy: [{ title: "asc" }, { id: "asc" }],
  });

type BulkUpdateToDefaultAvailabilityOptions = {
  ctx: {
    user: NonNullable<TrpcSessionUser>;
  };
  input: TBulkUpdateToDefaultAvailabilityInputSchema;
};

export const bulkUpdateToDefaultAvailabilityHandler = async ({
  ctx,
  input,
}: BulkUpdateToDefaultAvailabilityOptions) => {
  const { eventTypeIds, selectedDefaultScheduleId, previousScheduleId, useAccountDefault } = input;
  const userId = ctx.user.id;
  const scheduleId = selectedDefaultScheduleId ?? ctx.user.defaultScheduleId;
  const ids = Array.from(new Set(eventTypeIds));
  if (!ids.length || !scheduleId || (useAccountDefault && previousScheduleId !== scheduleId)) {
    throw new TRPCError({ code: "BAD_REQUEST" });
  }

  return prisma.$transaction(async (tx) => {
    const owned = await tx.schedule.findFirst({
      where: { id: scheduleId, userId },
      select: { id: true },
    });
    if (!owned) throw new TRPCError({ code: "FORBIDDEN" });

    const result = await tx.eventType.updateMany({
      where: {
        id: { in: ids },
        userId,
        teamId: null,
        parentId: null,
        ...(previousScheduleId !== undefined && { scheduleId: previousScheduleId }),
      },
      data: { scheduleId: useAccountDefault ? null : scheduleId },
    });
    if (result.count !== ids.length) throw new TRPCError({ code: "CONFLICT" });
    return result;
  });
};
