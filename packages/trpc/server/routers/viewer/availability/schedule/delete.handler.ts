import { prisma } from "@calcom/prisma";
import { TRPCError } from "@trpc/server";
import type { TrpcSessionUser } from "../../../../types";
import type { TDeleteInputSchema } from "./delete.schema";

type DeleteOptions = {
  ctx: {
    user: NonNullable<TrpcSessionUser>;
  };
  input: TDeleteInputSchema;
};

export const deleteHandler = async ({ input, ctx }: DeleteOptions) => {
  const { user } = ctx;
  // Read the current default and replace all references in the same transaction.
  // Concurrent deletes must never both observe the other schedule as a fallback.
  await prisma.$transaction(
    async (tx) => {
      const owner = await tx.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { defaultScheduleId: true },
      });
      const schedules = await tx.schedule.findMany({
        where: { userId: user.id },
        orderBy: { id: "asc" },
        select: { id: true },
      });
      if (!schedules.some((s) => s.id === input.scheduleId)) throw new TRPCError({ code: "UNAUTHORIZED" });
      const remaining = schedules.filter((s) => s.id !== input.scheduleId);
      const fallback = remaining.find((s) => s.id === owner.defaultScheduleId) ?? remaining[0];
      if (!fallback) throw new TRPCError({ code: "BAD_REQUEST" });

      await tx.host.updateMany({
        where: { userId: user.id, scheduleId: input.scheduleId },
        data: { scheduleId: fallback.id },
      });
      if (fallback.id !== owner.defaultScheduleId) {
        await tx.user.update({ where: { id: user.id }, data: { defaultScheduleId: fallback.id } });
      }
      await tx.availability.deleteMany({ where: { scheduleId: input.scheduleId } });
      await tx.schedule.delete({ where: { id: input.scheduleId, userId: user.id } });
    },
    { isolationLevel: "Serializable" }
  );
};
