import { bufferedBookingRange } from "@calcom/features/eventtypes/lib/getDefinedBufferTimes";

// A pausa é registrada na reserva para que edições do serviço não alterem compromissos existentes.
export function nexusProcessingWindow(metadata: unknown, start: Date, end: Date) {
  if (!metadata || typeof metadata !== "object" || !("nexusProcessing" in metadata)) return null;
  const value = metadata.nexusProcessing;
  if (typeof value !== "string" || !/^[1-9]\d{0,3}:[1-9]\d{0,3}$/.test(value)) return null;
  const [initialMinutes, processingMinutes] = value.split(":").map(Number);
  const processingStart = new Date(start.getTime() + initialMinutes * 60_000);
  const processingEnd = new Date(processingStart.getTime() + processingMinutes * 60_000);
  return processingEnd < end ? { start: processingStart, end: processingEnd } : null;
}

export const bookingConflictBuffersSelect = { beforeEventBuffer: true, afterEventBuffer: true } as const;
type BookingInterval = {
  metadata: unknown;
  startTime: Date;
  endTime: Date;
  eventType?: { beforeEventBuffer: number; afterEventBuffer: number } | null;
};

export function bookingConflictSearchRange(booking: BookingInterval) {
  const { startDate, endDate } = bufferedBookingRange(
    booking.startTime,
    booking.endTime,
    booking.eventType?.beforeEventBuffer,
    booking.eventType?.afterEventBuffer
  );
  return { startTime: { lt: endDate }, endTime: { gt: startDate } };
}

function occupiedIntervals(booking: BookingInterval) {
  const { metadata, startTime, endTime } = booking;
  const pause = nexusProcessingWindow(metadata, startTime, endTime);
  const start = new Date(startTime.getTime() - (booking.eventType?.beforeEventBuffer ?? 0) * 60_000);
  const end = new Date(endTime.getTime() + (booking.eventType?.afterEventBuffer ?? 0) * 60_000);
  return pause
    ? [
        { start, end: pause.start },
        { start: pause.end, end },
      ]
    : [{ start, end }];
}

export function bookingIntervalsOverlap(first: BookingInterval, second: BookingInterval) {
  const secondRanges = occupiedIntervals(second);
  return occupiedIntervals(first).some((left) =>
    secondRanges.some((right) => left.start < right.end && left.end > right.start)
  );
}
