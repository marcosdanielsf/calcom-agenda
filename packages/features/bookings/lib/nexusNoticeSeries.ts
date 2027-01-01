// Série da grade com frequência própria: só o convite da 1ª data vai ao contato, e o link dele vale para a série toda.
import prisma from "@calcom/prisma";
import { BookingStatus } from "@calcom/prisma/enums";

export const NOTICE_SERIES_MARK = "frequency";

export function isNoticeSeries(booking: { recurringEventId?: string | null; metadata?: unknown }) {
  const metadata = booking.metadata as { nexusOrigin?: unknown; nexusSeries?: unknown } | null | undefined;
  return (
    !!booking.recurringEventId &&
    metadata?.nexusOrigin === "agenda_grid" &&
    metadata.nexusSeries === NOTICE_SERIES_MARK
  );
}

export function findNextSeriesOccurrence(recurringEventId: string) {
  return prisma.booking.findFirst({
    where: {
      recurringEventId,
      status: { in: [BookingStatus.ACCEPTED, BookingStatus.PENDING] },
      startTime: { gte: new Date() },
    },
    orderBy: { startTime: "asc" },
    select: { id: true, uid: true },
  });
}

export function findFirstSeriesOccurrence(recurringEventId: string) {
  return prisma.booking.findFirst({
    where: { recurringEventId },
    orderBy: { startTime: "asc" },
    select: { iCalUID: true },
  });
}
