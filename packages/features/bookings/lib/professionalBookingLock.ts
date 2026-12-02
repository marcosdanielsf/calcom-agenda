import prisma from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";

export function professionalBookingLockKey(ownerId: number): string {
  return `nexus-agenda-professional:${ownerId}`;
}

export async function withProfessionalBookingLock<T>(ownerId: number, action: () => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      const lockKey = professionalBookingLockKey(ownerId);
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      return action();
    },
    {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      maxWait: 10_000,
      timeout: 30_000,
    }
  );
}

export async function hasProfessionalBookingConflict(input: {
  ownerId: number;
  start: Date;
  end: Date;
  excludeUid?: string;
}): Promise<boolean> {
  const count = await prisma.booking.count({
    where: {
      userId: input.ownerId,
      status: { in: ["ACCEPTED", "PENDING"] },
      startTime: { lt: input.end },
      endTime: { gt: input.start },
      ...(input.excludeUid ? { uid: { not: input.excludeUid } } : {}),
    },
  });
  return count > 0;
}
