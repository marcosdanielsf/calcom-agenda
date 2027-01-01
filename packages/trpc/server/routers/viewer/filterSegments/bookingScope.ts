import { prisma } from "@calcom/prisma";
import { TRPCError } from "@trpc/server";

export function assertBookingTable(tableIdentifier: string) {
  if (tableIdentifier !== "bookings") throw new TRPCError({ code: "BAD_REQUEST" });
}

export async function assertOwnBookingSegment(id: number, userId: number) {
  const segment = await prisma.filterSegment.findFirst({
    where: { id, userId, scope: "USER", tableIdentifier: "bookings" },
    select: { id: true },
  });
  if (!segment) throw new TRPCError({ code: "NOT_FOUND" });
}
