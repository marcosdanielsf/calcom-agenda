import { ownerDescription } from "@calcom/features/bookings/lib/ownerDescription";
import { checkRateLimitAndThrowError } from "@calcom/lib/checkRateLimitAndThrowError";
import logger from "@calcom/lib/logger";
import { prisma } from "@calcom/prisma";
import { withBookingSeriesLock } from "@calcom/prisma/withBookingSeriesLock";
import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import type { changeByOwnerInput } from "./changeByOwner.schema";

type Change = z.infer<typeof changeByOwnerInput>;
const fields = {
  id: true,
  uid: true,
  userId: true,
  eventTypeId: true,
  recurringEventId: true,
  status: true,
  startTime: true,
  updatedAt: true,
  rescheduled: true,
  paid: true,
  metadata: true,
  fromReschedule: true,
  payment: { select: { id: true }, take: 1 },
  eventType: { select: { disableCancelling: true, seatsPerTimeSlot: true, description: true } },
} as const;

function refuse(): never {
  throw new TRPCError({ code: "PRECONDITION_FAILED" });
}

export async function changeByOwnerHandler(owner: { id: number; email: string }, input: Change) {
  await checkRateLimitAndThrowError({ rateLimitingType: "core", identifier: `changeByOwner:${owner.id}` });
  const anchor = await prisma.booking.findFirst({
    where: { uid: input.uid, userId: owner.id },
    select: fields,
  });
  if (!anchor) throw new TRPCError({ code: "NOT_FOUND" });
  if ((anchor.updatedAt?.toISOString() ?? null) !== input.version) refuse();
  const series = anchor.recurringEventId;
  const cancelled = anchor.status === "CANCELLED";
  if (input.scope !== "one" && !series) refuse();
  const active = anchor.status === "ACCEPTED" || anchor.status === "PENDING";
  const inactive = cancelled || anchor.status === "REJECTED";
  // Deleting frees the slot only while the appointment has not started. Afterwards it is just hidden.
  const cancelFirst = input.action === "remove" && active && anchor.startTime > new Date();
  const hideOnly = input.action === "remove" && !cancelFirst;
  if (input.action === "remove" && input.cancel !== cancelFirst) refuse();
  // A past occurrence is removed one by one: the rest of its series may still need cancelling.
  if (hideOnly && !inactive && input.scope !== "one") refuse();
  if (input.action === "edit" && cancelled) refuse();
  const eventChanged =
    input.action === "edit" && (input.title !== undefined || input.description !== undefined);
  if (input.action === "edit" && !eventChanged && input.internalNote === undefined) refuse();
  // A note is written after the meeting and touches neither the calendar nor the guest.
  const noteOnly = input.action === "edit" && !eventChanged;
  // Each date has its own note: never replace them in bulk.
  if (noteOnly && input.scope !== "one") refuse();
  if (input.action === "edit" && anchor.status !== "ACCEPTED" && !(noteOnly && anchor.status === "PENDING"))
    refuse();
  if (!active && !inactive) refuse();
  if (input.action === "remove") {
    // Do not cancel a live booking if this server has not yet installed the archive column.
    const [available] = await prisma.$queryRaw<{ ready: boolean }[]>`
      SELECT EXISTS(SELECT FROM pg_attribute WHERE attrelid = '"Booking"'::regclass
        AND attname = 'nexusArchivedBy' AND NOT attisdropped) AS ready`;
    if (!available?.ready) refuse();
  }

  return withBookingSeriesLock(series ?? `booking:${anchor.uid}`, async (acquired) => {
    if (!acquired) throw new TRPCError({ code: "CONFLICT" });
    const now = new Date();
    const targets = await prisma.booking.findMany({
      where: {
        userId: owner.id,
        recurringEventId: series,
        eventTypeId: anchor.eventTypeId,
        status: anchor.status,
        ...(input.scope === "one" ? { uid: anchor.uid } : {}),
        ...(input.scope === "following"
          ? { startTime: { gte: anchor.startTime } }
          : !inactive && !hideOnly && !noteOnly
            ? { startTime: { gt: now } }
            : {}),
      },
      orderBy: [{ startTime: "asc" }, { id: "asc" }],
      take: 31,
      select: fields,
    });
    const lockedAnchor = targets.find((row) => row.id === anchor.id);
    if (
      targets.length > 30 ||
      !lockedAnchor ||
      (lockedAnchor.updatedAt?.toISOString() ?? null) !== input.version
    )
      refuse();
    for (const row of targets) {
      if (row.rescheduled || row.userId !== owner.id || row.status !== anchor.status) refuse();
      if (inactive || hideOnly) continue;
      const clinical =
        !!row.metadata &&
        typeof row.metadata === "object" &&
        !Array.isArray(row.metadata) &&
        ("nexusClinicalReturnCorrelation" in row.metadata || "nexusAppointmentTenant" in row.metadata);
      // Clinical notes belong in the patient record, not here.
      if (clinical) refuse();
      if (noteOnly) continue;
      if (
        !row.eventType ||
        row.eventType.seatsPerTimeSlot ||
        row.paid ||
        row.payment.length ||
        row.startTime <= now
      )
        refuse();
      if (input.action === "remove" && row.eventType.disableCancelling) refuse();
      // A Nexus Pix charge has no Payment row: cancelling here would leave it open.
      if (
        input.action === "remove" &&
        row.metadata &&
        typeof row.metadata === "object" &&
        !Array.isArray(row.metadata) &&
        row.metadata.requiresBookingPayment === true
      )
        refuse();
      if (
        input.action === "edit" &&
        input.description !== undefined &&
        row.metadata !== null &&
        (typeof row.metadata !== "object" || Array.isArray(row.metadata))
      )
        refuse();
    }

    let completed = 0;
    // Each occurrence can touch an external calendar. Stop at the first uncertain result, never replay the batch.
    for (const row of targets) {
      try {
        if (input.action === "remove") {
          if (cancelFirst) {
            const { default: cancel } = await import("@calcom/features/bookings/lib/handleCancelBooking");
            const result = await cancel({
              userId: owner.id,
              ownerGuard: {
                updatedAt: row.updatedAt,
                eventTypeId: row.eventTypeId,
                recurringEventId: series,
                status: row.status,
              },
              bookingData: {
                uid: row.uid,
                cancelledBy: owner.email,
                cancellationReason: input.reason,
                // Delete only asks for confirmation; the reason is optional even if "Cancel" requires one.
                skipCancellationReasonValidation: true,
              },
            });
            if (!result.success) refuse();
          }
          // Restrict the marker to the organizer's view. Other viewers keep the original cancellation.
          const storedStatus = cancelFirst ? "cancelled" : row.status.toLowerCase();
          const affected = await prisma.$executeRaw`
            UPDATE "Booking"
            SET "nexusArchivedBy" = ${owner.id}
            WHERE id = ${row.id} AND "userId" = ${owner.id} AND status::text = ${storedStatus}
              AND "rescheduled" IS NOT TRUE AND "recurringEventId" IS NOT DISTINCT FROM ${series}`;
          if (affected !== 1) refuse();
        } else {
          const previous =
            row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
              ? row.metadata
              : {};
          const saved = await prisma.$transaction(async (tx) => {
            const result = await tx.booking.updateMany({
              where: {
                id: row.id,
                userId: owner.id,
                recurringEventId: series,
                eventTypeId: anchor.eventTypeId,
                status: anchor.status,
                updatedAt: row.updatedAt,
                ...(noteOnly
                  ? { rescheduled: row.rescheduled }
                  : { startTime: { gt: new Date() }, paid: false, payment: { none: {} } }),
              },
              data: {
                // A note lives in another table: bump the version so a stale dialog cannot overwrite it.
                updatedAt: new Date(),
                ...(input.title !== undefined ? { title: input.title } : {}),
                ...(input.description !== undefined
                  ? { metadata: { ...previous, nexusPublicDescription: input.description ?? "" } }
                  : {}),
              },
            });
            if (result.count === 1 && input.internalNote !== undefined && row.id === anchor.id) {
              await tx.bookingInternalNote.deleteMany({
                where: { bookingId: row.id, createdById: owner.id, notePresetId: null },
              });
              // After a reschedule an empty row is what keeps the earlier note from coming back.
              if (input.internalNote || row.fromReschedule) {
                await tx.bookingInternalNote.create({
                  data: { bookingId: row.id, createdById: owner.id, text: input.internalNote ?? "" },
                });
              }
            }
            return result;
          });
          if (saved.count !== 1) refuse();
          // Only title and public description exist in the external calendar.
          if (!eventChanged) {
            completed++;
            continue;
          }
          const {
            buildCalendarEvent,
            getBooking,
            getOrganizerData,
            prepareAttendeesList,
            updateCalendarEvent,
          } = await import("./addGuests.handler");
          const booking = await getBooking(row.id);
          if (
            booking.userId !== owner.id ||
            booking.status !== "ACCEPTED" ||
            (input.title !== undefined && booking.title !== input.title) ||
            (input.description !== undefined &&
              ownerDescription(booking.metadata) !== (input.description ?? ""))
          )
            refuse();
          const event = await buildCalendarEvent(
            booking,
            await getOrganizerData(owner.id),
            await prepareAttendeesList(booking.attendees)
          );
          event.description = ownerDescription(booking.metadata) ?? row.eventType?.description ?? "";
          await updateCalendarEvent(booking, event, true);
        }
        completed++;
      } catch (error) {
        const failure = error as { name?: string; code?: string; statusCode?: number; message?: string } | null;
        logger.error(
          `changeByOwner ${input.action} stopped at booking ${row.uid}: ${failure?.name ?? "Error"} ${
            failure?.statusCode ?? failure?.code ?? ""
          } ${
            // A database error message repeats the query arguments, which would include the note text.
            input.action === "edit" && input.internalNote !== undefined
              ? ""
              : String(failure?.message ?? error).slice(0, 200)
          }`
        );
        // 502 is handleCancelBooking saying it cancelled but could not confirm the calendar or the notice.
        const cancelledOnly =
          input.action === "remove" && failure?.statusCode === 502;
        return { completed, total: targets.length, uncertain: true, cancelledOnly };
      }
    }
    return { completed, total: targets.length, uncertain: false, cancelledOnly: false };
  });
}

/** The organizer's note on an appointment. Anyone else gets NOT_FOUND. */
export async function ownerNoteHandler(owner: { id: number }, input: { uid: string }) {
  const select = {
    fromReschedule: true,
    internalNote: {
      where: { createdById: owner.id, notePresetId: null },
      orderBy: { id: "desc" as const },
      take: 1,
      select: { text: true },
    },
  };
  let booking = await prisma.booking.findFirst({ where: { uid: input.uid, userId: owner.id }, select });
  if (!booking) throw new TRPCError({ code: "NOT_FOUND" });
  // A reschedule creates a new booking: read the note from the one it replaced, without touching that flow.
  for (let hop = 0; hop < 10 && booking && !booking.internalNote.length && booking.fromReschedule; hop++) {
    booking = await prisma.booking.findFirst({ where: { uid: booking.fromReschedule }, select });
  }
  return { text: booking?.internalNote[0]?.text ?? "" };
}
