// Atualizado: 2026-12-06 05:59 BRT. Hold Pix vencido não bloqueia novos horários.
import prisma from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";

export function professionalBookingLockKey(ownerId: number): string {
  return `nexus-agenda-professional:${ownerId}`;
}

export function clinicalMappedIndividualOwner(eventType: {
  userId: number | null;
  teamId: number | null;
  schedulingType: string | null;
  seatsPerTimeSlot: number | null;
  metadata: unknown;
}): number | null {
  if (
    !eventType.userId ||
    eventType.teamId !== null ||
    eventType.schedulingType !== null ||
    eventType.seatsPerTimeSlot !== null ||
    !eventType.metadata ||
    typeof eventType.metadata !== "object" ||
    Array.isArray(eventType.metadata) ||
    typeof (eventType.metadata as Record<string, unknown>).nexusServiceId !== "string" ||
    !(eventType.metadata as Record<string, string>).nexusServiceId.trim()
  ) {
    return null;
  }
  return eventType.userId;
}

export async function withClinicalMappedProfessionalLock<T>(
  eventTypeId: unknown,
  action: () => Promise<T>
): Promise<T> {
  if (!Number.isInteger(eventTypeId) || Number(eventTypeId) <= 0) return action();
  const eventType = await prisma.eventType.findUnique({
    where: { id: Number(eventTypeId) },
    select: {
      userId: true,
      teamId: true,
      schedulingType: true,
      seatsPerTimeSlot: true,
      metadata: true,
    },
  });
  if (!eventType) return action();
  const ownerId = clinicalMappedIndividualOwner(eventType);
  return ownerId ? withProfessionalBookingLock(ownerId, action) : action();
}

export async function withProfessionalBookingLock<T>(ownerId: number, action: () => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async (tx) => {
      const lockKey = professionalBookingLockKey(ownerId);
      // ::text: a funcao devolve void e o $queryRaw do Prisma nao desserializa void (500 em toda reserva).
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))::text`;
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
  const bookings = await prisma.booking.findMany({
    where: {
      userId: input.ownerId,
      status: { in: ["ACCEPTED", "PENDING"] },
      startTime: { lt: input.end },
      endTime: { gt: input.start },
      ...(input.excludeUid ? { uid: { not: input.excludeUid } } : {}),
    },
    select: { status: true, createdAt: true, metadata: true },
  });
  const now = Date.now();
  return bookings.some((booking) => {
    if (booking.status === "ACCEPTED") return true;
    const metadata =
      booking.metadata && typeof booking.metadata === "object" && !Array.isArray(booking.metadata)
        ? booking.metadata
        : {};
    if (metadata.requiresBookingPayment !== true) return true;
    const expiresAt =
      typeof metadata.nexusPaymentExpiresAt === "string"
        ? Date.parse(metadata.nexusPaymentExpiresAt)
        : booking.createdAt.getTime() + 30 * 60_000;
    return expiresAt > now;
  });
}
