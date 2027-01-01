// Série da grade com frequência própria: só o convite da 1ª data vai ao contato, e o link dele vale para a série toda.
import prisma from "@calcom/prisma";
import { BookingStatus } from "@calcom/prisma/enums";
import short from "short-uuid";
import { v5 as uuidv5 } from "uuid";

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

export async function findFirstSeriesOccurrence(recurringEventId: string) {
  const select = { iCalUID: true, startTime: true, endTime: true } as const;
  // Mesmo uid do convite (createByOwner): a ordem por data muda se uma ocorrência for remarcada.
  const uid = short().fromUUID(uuidv5(`agenda-grid:${recurringEventId}:0`, uuidv5.URL));
  const first = await prisma.booking.findFirst({ where: { uid, recurringEventId }, select });
  return (
    first ?? prisma.booking.findFirst({ where: { recurringEventId }, orderBy: { startTime: "asc" }, select })
  );
}
