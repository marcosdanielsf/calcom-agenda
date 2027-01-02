import { ownerDescription } from "@calcom/features/bookings/lib/ownerDescription";
import { checkRateLimitAndThrowError } from "@calcom/lib/checkRateLimitAndThrowError";
import logger from "@calcom/lib/logger";
import { prisma } from "@calcom/prisma";
import { withBookingSeriesLock } from "@calcom/prisma/withBookingSeriesLock";
import { MembershipRole, SchedulingType } from "@calcom/prisma/enums";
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
                where: { bookingId: row.id, notePresetId: null },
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
      where: { notePresetId: null },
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

type Actor = { id: number };

function stop(message: string, code: "PRECONDITION_FAILED" | "CONFLICT" | "NOT_FOUND" = "PRECONDITION_FAILED"): never {
  throw new TRPCError({ code, message });
}

const hostUser = {
  id: true,
  name: true,
  username: true,
  email: true,
  destinationCalendar: true,
} as const;

/** Who the appointment can move to. Only rotation team calendars, only hosts of that same event type. */
async function reassignContext(actor: Actor, uid: string) {
  const booking = await prisma.booking.findUnique({
    where: { uid },
    select: {
      id: true,
      uid: true,
      userId: true,
      eventTypeId: true,
      recurringEventId: true,
      status: true,
      startTime: true,
      endTime: true,
      updatedAt: true,
      rescheduled: true,
      paid: true,
      location: true,
      metadata: true,
      payment: { select: { id: true }, take: 1 },
      references: {
        where: { deleted: null },
        select: {
          id: true,
          type: true,
          uid: true,
          meetingId: true,
          meetingPassword: true,
          meetingUrl: true,
          externalCalendarId: true,
          thirdPartyRecurringEventId: true,
          credentialId: true,
          delegationCredentialId: true,
        },
      },
      eventType: {
        select: {
          teamId: true,
          schedulingType: true,
          seatsPerTimeSlot: true,
          destinationCalendar: { select: { id: true } },
          hosts: {
            select: {
              isFixed: true,
              groupId: true,
              user: { select: hostUser },
              member: { select: { teamId: true, userId: true, accepted: true } },
            },
          },
        },
      },
    },
  });
  const type = booking?.eventType;
  if (!booking?.userId || !type?.teamId) stop("agenda_reassign_unavailable", "NOT_FOUND");
  if (booking.userId !== actor.id) {
    const admin = await prisma.membership.findFirst({
      where: {
        userId: actor.id,
        teamId: type.teamId,
        accepted: true,
        role: { in: [MembershipRole.OWNER, MembershipRole.ADMIN] },
      },
      select: { id: true },
    });
    if (!admin) stop("agenda_reassign_unavailable", "NOT_FOUND");
  }
  const metadata =
    booking.metadata && typeof booking.metadata === "object" && !Array.isArray(booking.metadata)
      ? booking.metadata
      : {};
  if (
    type.schedulingType !== SchedulingType.ROUND_ROBIN ||
    type.seatsPerTimeSlot ||
    type.hosts.some((host) => host.isFixed || host.groupId) ||
    booking.status !== "ACCEPTED" ||
    booking.startTime <= new Date() ||
    booking.recurringEventId ||
    booking.rescheduled ||
    booking.paid ||
    booking.payment.length ||
    metadata.requiresBookingPayment === true ||
    "nexusClinicalReturnCorrelation" in metadata ||
    "nexusAppointmentTenant" in metadata
  )
    stop("agenda_reassign_unavailable");
  // A generated meeting link dies with the old event and the guest is not told about a new one.
  // Only Google Calendar is known not to e-mail the guest when an event is created or deleted.
  if (
    booking.location?.startsWith("integrations:") ||
    "videoCallUrl" in metadata ||
    type.destinationCalendar ||
    booking.references.some((reference) => reference.type !== "google_calendar" || reference.meetingUrl)
  )
    stop("agenda_reassign_unsupported");
  const hosts = type.hosts
    .filter(
      ({ user, member }) => member?.accepted && member.teamId === type.teamId && member.userId === user.id
    )
    .map(({ user }) => user);
  return { booking, hosts };
}

export async function reassignOptionsHandler(actor: Actor, input: { uid: string }) {
  const { booking, hosts } = await reassignContext(actor, input.uid);
  return {
    version: booking.updatedAt?.toISOString() ?? null,
    hosts: hosts
      .filter((host) => host.id !== booking.userId)
      .map((host) => ({ id: host.id, name: host.name || host.username || host.email })),
  };
}

export async function reassignByOwnerHandler(
  actor: Actor,
  input: { uid: string; hostId: number; version: string | null }
) {
  await checkRateLimitAndThrowError({ rateLimitingType: "core", identifier: `reassignByOwner:${actor.id}` });
  return withBookingSeriesLock(`booking:${input.uid}`, async (acquired) => {
    if (!acquired) throw new TRPCError({ code: "CONFLICT" });
    const { withProfessionalBookingLock, hasProfessionalBookingConflict } = await import(
      "@calcom/features/bookings/lib/professionalBookingLock"
    );
    return withProfessionalBookingLock(input.hostId, async () => {
      const { booking, hosts } = await reassignContext(actor, input.uid);
      if ((booking.updatedAt?.toISOString() ?? null) !== input.version) stop("agenda_reassign_stale");
      const next = hosts.find((host) => host.id === input.hostId && host.id !== booking.userId);
      const previousId = booking.userId as number;
      if (!next) stop("agenda_reassign_unavailable");
      if (
        await hasProfessionalBookingConflict({
          ownerId: next.id,
          start: booking.startTime,
          end: booking.endTime,
          eventTypeId: booking.eventTypeId ?? undefined,
          excludeUid: booking.uid,
        })
      )
        stop("agenda_reassign_conflict", "CONFLICT");

      const { getUsersCredentialsIncludeServiceAccountKey } = await import(
        "@calcom/app-store/delegationCredential"
      );
      const { getBusyCalendarTimes } = await import("@calcom/features/calendars/lib/CalendarManager");
      const { default: EventManager } = await import("@calcom/features/bookings/lib/EventManager");
      const { buildCalendarEvent, getBooking, getOrganizerData, prepareAttendeesList } = await import(
        "./addGuests.handler"
      );
      const credentials = (await getUsersCredentialsIncludeServiceAccountKey(next)).filter(
        (credential) => credential.type === "google_calendar"
      );
      const destination = next.destinationCalendar;
      if (destination && destination.integration !== "google_calendar") stop("agenda_reassign_unsupported");
      const hadEvent = booking.references.length > 0;
      if (hadEvent && !credentials.length) stop("agenda_reassign_no_calendar");
      if (credentials.length) {
        const busy = await getBusyCalendarTimes(
          credentials,
          booking.startTime.toISOString(),
          booking.endTime.toISOString(),
          await prisma.selectedCalendar.findMany({ where: { userId: next.id } }),
          "booking"
        );
        if (!busy.success) stop("agenda_reassign_calendar_failed");
        if (
          busy.data.some(
            (time) => new Date(time.start) < booking.endTime && new Date(time.end) > booking.startTime
          )
        )
          stop("agenda_reassign_conflict", "CONFLICT");
      }

      const current = await getBooking(booking.id);
      const event = await buildCalendarEvent(
        { ...current, userPrimaryEmail: next.email, destinationCalendar: destination },
        await getOrganizerData(next.id),
        await prepareAttendeesList(current.attendees)
      );
      event.destinationCalendar = destination ? [destination] : [];
      event.iCalUID = undefined;
      const newManager = new EventManager({ ...next, credentials });

      // 1. Create in the new person's calendar. Nothing has changed yet if this fails.
      let created: Awaited<ReturnType<typeof newManager.create>>["referencesToCreate"] = [];
      let iCalUID: string | undefined;
      const undoCreated = async () => {
        if (!created.length) return;
        await newManager.deleteEventsAndMeetings({ event, bookingReferences: created, verifyDeletion: true });
      };
      if (credentials.length) {
        const result = await newManager.create(event);
        created = result.referencesToCreate.filter((reference) => reference.uid);
        iCalUID = result.results.find((item) => item.success)?.iCalUID ?? undefined;
        if (!result.results.length || result.results.some((item) => !item.success) || !created.length) {
          try {
            await undoCreated();
          } catch (error) {
            logger.error(`reassignByOwner left an event behind for ${booking.uid}: ${String(error).slice(0, 200)}`);
            stop("agenda_reassign_leftover");
          }
          stop("agenda_reassign_calendar_failed");
        }
      }

      // 2. Move the appointment. On failure take the new event back.
      try {
        await prisma.$transaction(async (tx) => {
          const moved = await tx.booking.updateMany({
            where: { id: booking.id, userId: previousId, status: "ACCEPTED", updatedAt: booking.updatedAt },
            data: {
              userId: next.id,
              userPrimaryEmail: next.email,
              destinationCalendarId: destination?.id ?? null,
              updatedAt: new Date(),
              ...(iCalUID ? { iCalUID } : {}),
            },
          });
          if (moved.count !== 1) stop("agenda_reassign_stale");
          await tx.bookingReference.updateMany({ where: { bookingId: booking.id }, data: { deleted: true } });
          if (created.length) {
            await tx.bookingReference.createMany({
              data: created.map((reference) => ({ ...reference, bookingId: booking.id })),
            });
          }
        });
      } catch (error) {
        logger.error(`reassignByOwner could not save ${booking.uid}: ${String(error).slice(0, 200)}`);
        try {
          await undoCreated();
        } catch (undoError) {
          logger.error(`reassignByOwner left an event behind for ${booking.uid}: ${String(undoError).slice(0, 200)}`);
          stop("agenda_reassign_leftover");
        }
        stop("agenda_reassign_not_saved");
      }

      // 3. Remove the old event. The change is already saved, so a failure is reported, never hidden.
      if (!hadEvent) return { oldEventRemoved: true };
      try {
        const previous = await prisma.user.findUniqueOrThrow({ where: { id: previousId }, select: hostUser });
        const oldManager = new EventManager({
          ...previous,
          credentials: await getUsersCredentialsIncludeServiceAccountKey(previous),
        });
        await oldManager.deleteEventsAndMeetings({
          event: {
            ...event,
            destinationCalendar: current.destinationCalendar ? [current.destinationCalendar] : [],
          },
          bookingReferences: booking.references,
          verifyDeletion: true,
        });
        return { oldEventRemoved: true };
      } catch (error) {
        logger.error(`reassignByOwner kept the old event of ${booking.uid}: ${String(error).slice(0, 200)}`);
        return { oldEventRemoved: false };
      }
    });
  });
}
