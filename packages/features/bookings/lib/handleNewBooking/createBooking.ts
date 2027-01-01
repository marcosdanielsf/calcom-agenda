import dayjs from "@calcom/dayjs";
import { ErrorCode } from "@calcom/lib/errorCodes";
import { ErrorWithCode } from "@calcom/lib/errors";
import { HttpError } from "@calcom/lib/http-error";
import { isPrismaObjOrUndefined } from "@calcom/lib/isPrismaObj";
import { withReporting } from "@calcom/lib/sentryWrapper";
import prisma from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";
import type { CreationSource } from "@calcom/prisma/enums";
import { BookingStatus } from "@calcom/prisma/enums";
import { userMetadata } from "@calcom/prisma/zod-utils";
import type { CalendarEvent } from "@calcom/types/Calendar";
import type short from "short-uuid";
import { sharedSeatLocation } from "../get-booking";
import type { TgetBookingDataSchema } from "../getBookingDataSchema";
import type { PublicCollectiveBookingLink } from "../nexusServiceCollective";
import type { AwaitedBookingData, EventTypeId } from "./getBookingData";
import type { NewBookingEventType } from "./getEventTypesFromDB";
import type { LoadedUsers } from "./loadUsers";
import type { OriginalRescheduledBooking } from "./originalRescheduledBookingUtils";
import type { PaymentAppData, Tracking } from "./types";

type ReqBodyWithEnd = TgetBookingDataSchema & { end: string };

// Another request created the first seat while this request was checking availability.
export class SeatGroupAlreadyCreated extends Error {}

type ClassMove = {
  referenceUid: string;
  sourceId: number;
  attendeeId: number;
  eventTypeId: number;
  email: string;
  startTime: Date;
  endTime: Date;
};

export async function moveClassSeat(tx: Prisma.TransactionClient, move: ClassMove, targetId: number) {
  const conflict = () => new HttpError({ statusCode: 409, message: ErrorCode.BookingConflict });
  if (move.sourceId === targetId) throw conflict();

  // All transfers lock the two groups in the same order, including opposite transfers.
  const [calendar] = await tx.$queryRaw<{ capacity: number; owner: number }[]>`
    SELECT "seatsPerTimeSlot" AS capacity, "userId" AS owner FROM "EventType"
    WHERE id = ${move.eventTypeId} AND "teamId" IS NULL AND "seatsPerTimeSlot" >= 2
      AND "disableRescheduling" = false AND metadata->>'nexusClass' = 'true'
      AND metadata->>'nexusBookingPaused' IS DISTINCT FROM 'true'
    FOR SHARE`;
  if (!calendar) throw conflict();
  await tx.$queryRaw`SELECT id FROM "Booking"
    WHERE id IN (${move.sourceId}, ${targetId}) ORDER BY id FOR UPDATE`;
  const groups = await tx.booking.findMany({
    where: {
      id: { in: [move.sourceId, targetId] },
      userId: calendar.owner,
      eventTypeId: move.eventTypeId,
      status: BookingStatus.ACCEPTED,
      paid: false,
      recurringEventId: null,
    },
    select: { id: true, startTime: true, endTime: true, attendees: {
      select: { id: true, email: true, bookingSeat: { select: { bookingId: true, referenceUid: true } } },
    } },
  });
  const source = groups.find(({ id }) => id === move.sourceId);
  const target = groups.find(({ id }) => id === targetId);
  const person = source?.attendees.find(({ id }) => id === move.attendeeId);
  if (!source || !target || !person || person.bookingSeat?.referenceUid !== move.referenceUid ||
      person.bookingSeat.bookingId !== source.id || person.email.toLowerCase() !== move.email.toLowerCase() ||
      +target.startTime !== +move.startTime || +target.endTime !== +move.endTime ||
      target.attendees.some(({ email }) => email.toLowerCase() === person.email.toLowerCase())) throw conflict();
  // Recheck under both locks: a transfer waiting for capacity can cross the start of class.
  if (source.startTime.getTime() <= Date.now()) {
    throw new HttpError({ statusCode: 403, message: "rescheduling_is_disabled" });
  }
  if (target.attendees.length >= calendar.capacity) {
    throw new HttpError({ statusCode: 409, message: ErrorCode.BookingSeatsFull });
  }
  const moved = await tx.bookingSeat.updateMany({
    where: { referenceUid: move.referenceUid, attendeeId: person.id, bookingId: source.id },
    data: { bookingId: target.id },
  });
  if (moved.count !== 1) throw conflict();
  await tx.attendee.update({
    where: { id: person.id, bookingId: source.id },
    data: { bookingId: target.id, noShow: false },
    select: { id: true },
  });
  if (source.attendees.length === 1) {
    await tx.booking.update({
      where: { id: source.id },
      data: { status: BookingStatus.CANCELLED },
      select: { id: true },
    });
  }
}

type FirstSeat = {
  move?: ClassMove;
  referenceUid: string;
  email: string;
  phoneNumber?: string | null;
  data: Prisma.InputJsonObject;
  metadata: Prisma.InputJsonObject;
};

type CreateBookingParams = {
  firstSeat?: FirstSeat;
  uid: short.SUUID;
  persistedMetadata?: Prisma.InputJsonObject;
  rescheduledBy: string | undefined;
  reqBody: {
    user: ReqBodyWithEnd["user"];
    metadata: ReqBodyWithEnd["metadata"];
    recurringEventId: ReqBodyWithEnd["recurringEventId"];
  };
  eventType: {
    eventTypeData: NewBookingEventType;
    id: EventTypeId;
    slug: AwaitedBookingData["eventTypeSlug"];
    organizerUser: LoadedUsers[number] & {
      isFixed?: boolean;
      metadata?: Prisma.JsonValue;
    };
    isConfirmedByDefault: boolean;
    paymentAppData: PaymentAppData;
  };
  input: {
    bookerEmail: AwaitedBookingData["email"];
    rescheduleReason: AwaitedBookingData["rescheduleReason"];
    smsReminderNumber: AwaitedBookingData["smsReminderNumber"];
    responses: ReqBodyWithEnd["responses"] | null;
  };
  evt: CalendarEvent;
  originalRescheduledBooking: OriginalRescheduledBooking;
  creationSource?: CreationSource;
  tracking?: Tracking;
  publicCollectiveBookingLink?: PublicCollectiveBookingLink;
};

function updateEventDetails(
  evt: CalendarEvent,
  originalRescheduledBooking: OriginalRescheduledBooking | null
) {
  if (originalRescheduledBooking) {
    evt.description = originalRescheduledBooking?.description || evt.description;
    evt.location = evt.location || originalRescheduledBooking?.location;
  }
}

// Define the function with underscore prefix
const _createBooking = async ({
  firstSeat,
  uid,
  persistedMetadata,
  reqBody,
  eventType,
  input,
  evt,
  originalRescheduledBooking,
  rescheduledBy,
  creationSource,
  tracking,
  publicCollectiveBookingLink,
}: CreateBookingParams & { rescheduledBy: string | undefined }) => {
  updateEventDetails(evt, originalRescheduledBooking);

  const bookingAndAssociatedData = buildNewBookingData({
    uid,
    persistedMetadata,
    rescheduledBy,
    reqBody,
    eventType,
    input,
    evt,
    originalRescheduledBooking,
    creationSource,
    tracking,
  });

  return await saveBooking(
    bookingAndAssociatedData,
    originalRescheduledBooking,
    eventType.paymentAppData,
    eventType.organizerUser,
    publicCollectiveBookingLink,
    eventType.id,
    firstSeat
  );
};

export const createBooking = withReporting(_createBooking, "createBooking");

async function saveBooking(
  bookingAndAssociatedData: ReturnType<typeof buildNewBookingData>,
  originalRescheduledBooking: OriginalRescheduledBooking,
  paymentAppData: PaymentAppData,
  organizerUser: CreateBookingParams["eventType"]["organizerUser"],
  publicLink?: PublicCollectiveBookingLink,
  collectiveEventTypeId?: EventTypeId,
  firstSeat?: FirstSeat
) {
  const { newBookingData, originalBookingUpdateDataForCancellation } = bookingAndAssociatedData;
  const createBookingObj = {
    include: {
      user: {
        select: {
          uuid: true,
          email: true,
          name: true,
          timeZone: true,
          username: true,
          isPlatformManaged: true,
        },
      },
      attendees: true,
      payment: true,
      references: true,
    },
    data: newBookingData,
  };

  if (originalRescheduledBooking?.paid && originalRescheduledBooking?.payment) {
    const bookingPayment = originalRescheduledBooking.payment.find((payment) => payment.success);
    if (bookingPayment) {
      createBookingObj.data.payment = { connect: { id: bookingPayment.id } };
    }
  }

  if (typeof paymentAppData.price === "number" && paymentAppData.price > 0) {
    await prisma.credential.findFirstOrThrow({
      where: {
        appId: paymentAppData.appId,
        ...(paymentAppData.credentialId ? { id: paymentAppData.credentialId } : { userId: organizerUser.id }),
      },
      select: { id: true },
    });
  }

  try {
    return await prisma.$transaction(async (tx) => {
      if (publicLink) {
        const [binding] = await tx.$queryRaw<{ personalEventTypeId: number }[]>`
          SELECT link."personalEventTypeId" FROM "NexusPublicCollectiveBinding" link
          JOIN "EventType" personal ON personal.id = link."personalEventTypeId"
          JOIN "EventType" collective ON collective.id = link."collectiveEventTypeId"
          JOIN "Membership" member ON member."teamId" = collective."teamId" AND member."userId" = ${publicLink.actorId}
          JOIN "Account" actor ON actor."userId" = member."userId" AND actor.provider = 'nexus'
            AND actor."providerAccountId" = link."authorizedBy"::TEXT || ':' || link."workspaceKey"
          WHERE link."tenantId" = ${publicLink.tenantId}::uuid AND link."workspaceKey" = ${publicLink.workspaceKey}
            AND link."pageId" = ${publicLink.pageId}::uuid AND link."serviceId" = ${publicLink.serviceId}::uuid
            AND link."collectiveEventTypeId" = ${collectiveEventTypeId ?? null}
            AND personal."userId" = ${publicLink.publicOwnerId} AND personal."teamId" IS NULL
            AND member.accepted AND member.role IN ('OWNER', 'ADMIN')
            AND collective.hidden AND collective."schedulingType" = 'collective'
            AND collective.length = ${publicLink.durationMinutes}
            AND collective.metadata->>'nexusCollectivePageId' = link."pageId"::TEXT
            AND collective.metadata->>'nexusCollectiveServiceId' = link."serviceId"::TEXT
            AND collective.metadata->>'nexusBookingPaused' IS DISTINCT FROM 'true'
          FOR SHARE OF link, personal, collective, member, actor
        `;
        if (!binding || originalRescheduledBooking) {
          throw new HttpError({ statusCode: 404, message: "event_type_not_found" });
        }
        createBookingObj.data.metadata = {
          ...(createBookingObj.data.metadata as Prisma.InputJsonObject),
          nexusPublicCollectiveRequest: publicLink.requestId,
          nexusPublicCollectivePage: publicLink.pageId,
          nexusPublicCollectiveService: publicLink.serviceId,
          nexusPublicCollectiveOwner: String(publicLink.publicOwnerId),
          nexusPublicCollectiveScope: JSON.stringify([publicLink.tenantId, publicLink.workspaceKey]),
        };
      }
      if (originalBookingUpdateDataForCancellation) {
        await tx.booking.update(originalBookingUpdateDataForCancellation);
      }

      // Before the first reservation there is no Booking row to lock. Serialize only this slot.
      if (firstSeat && collectiveEventTypeId && newBookingData.status === BookingStatus.ACCEPTED) {
        const startTime = new Date(newBookingData.startTime);
        const key = `agenda:seats:${collectiveEventTypeId}:${startTime.toISOString()}`;
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
        const group = await tx.booking.findFirst({
          where: { eventTypeId: collectiveEventTypeId, startTime, status: BookingStatus.ACCEPTED },
          select: { id: true },
        });
        if (group) throw new SeatGroupAlreadyCreated();
      }

      if (firstSeat?.move) {
        const booking = await tx.booking.create({
          ...createBookingObj,
          data: { ...newBookingData, attendees: undefined },
        });
        await moveClassSeat(tx, firstSeat.move, booking.id);
        booking.attendees = await tx.attendee.findMany({ where: { bookingId: booking.id } });
        return { ...booking, userUuid: booking.user?.uuid ?? null };
      }
      const booking = await tx.booking.create(createBookingObj);
      if (firstSeat) {
        const attendee = booking.attendees.find((person) =>
          person.email === firstSeat.email ||
          (firstSeat.phoneNumber && person.phoneNumber === firstSeat.phoneNumber)
        );
        if (!attendee) throw new HttpError({ statusCode: 409, message: ErrorCode.BookingConflict });
        await tx.bookingSeat.create({
          data: {
            referenceUid: firstSeat.referenceUid,
            data: firstSeat.data,
            metadata: firstSeat.metadata,
            booking: { connect: { id: booking.id } },
            attendee: { connect: { id: attendee.id } },
          },
        });
      }

      return { ...booking, userUuid: booking.user?.uuid ?? null };
    });
  } catch (error) {
    // Atualizado: 2026-11-20 08:17 BRT. O trigger serializa a capacidade depois da
    // checagem de availability; traduza apenas lotacao para o conflito nativo do booker.
    const details =
      error && typeof error === "object"
        ? [
            error instanceof Error ? error.message : "",
            "meta" in error && typeof error.meta === "object" && error.meta ? JSON.stringify(error.meta) : "",
          ].join(" ")
        : "";
    if (details.includes("NEXUS_RESOURCE_CAPACITY_EXCEEDED")) {
      throw new ErrorWithCode(ErrorCode.BookingConflict, ErrorCode.BookingConflict);
    }
    if (details.includes("nexus_retired_personal_booking")) {
      throw new HttpError({ statusCode: 404, message: "event_type_not_found" });
    }
    throw error;
  }
}

function getEventTypeRel(eventTypeId: EventTypeId) {
  return eventTypeId ? { connect: { id: eventTypeId } } : {};
}

function getAttendeesData(evt: Pick<CalendarEvent, "attendees" | "team">) {
  //if attendee is team member, it should fetch their locale not booker's locale
  //perhaps make email fetch request to see if his locale is stored, else
  const teamMembers = evt?.team?.members ?? [];

  return evt.attendees.concat(teamMembers).map((attendee) => ({
    name: attendee.name,
    email: attendee.email,
    timeZone: attendee.timeZone,
    locale: attendee.language.locale,
    phoneNumber: attendee.phoneNumber,
  }));
}

function buildNewBookingData(params: CreateBookingParams) {
  const {
    uid,
    persistedMetadata,
    evt,
    reqBody,
    eventType,
    input,
    originalRescheduledBooking,
    rescheduledBy,
    creationSource,
    tracking,
  } = params;

  const attendeesData = getAttendeesData(evt);
  const eventTypeRel = getEventTypeRel(eventType.id);
  const newBookingData: Prisma.BookingCreateInput = {
    uid,
    userPrimaryEmail: evt.organizer.email,
    responses: input.responses === null || evt.seatsPerTimeSlot ? Prisma.JsonNull : input.responses,
    title: evt.title,
    startTime: dayjs.utc(evt.startTime).toDate(),
    endTime: dayjs.utc(evt.endTime).toDate(),
    description: evt.seatsPerTimeSlot ? null : evt.additionalNotes,
    customInputs: isPrismaObjOrUndefined(evt.customInputs),
    status: eventType.isConfirmedByDefault ? BookingStatus.ACCEPTED : BookingStatus.PENDING,
    oneTimePassword: evt.oneTimePassword,
    location: evt.location,
    eventType: eventTypeRel,
    smsReminderNumber: input.smsReminderNumber,
    metadata: persistedMetadata ?? reqBody.metadata,
    attendees: {
      createMany: {
        data: attendeesData,
      },
    },
    dynamicEventSlugRef: !eventType.id ? eventType.slug : null,
    dynamicGroupSlugRef: !eventType.id ? (reqBody.user as string).toLowerCase() : null,
    iCalUID: evt.iCalUID ?? "",
    iCalSequence: originalRescheduledBooking ? evt.iCalSequence || 1 : 0,
    user: {
      connect: {
        id: eventType.organizerUser.id,
      },
    },
    destinationCalendar:
      evt.destinationCalendar && evt.destinationCalendar.length > 0
        ? {
            connect: { id: evt.destinationCalendar[0].id },
          }
        : undefined,
    creationSource,
    tracking: tracking ? { create: tracking } : undefined,
  };

  if (reqBody.recurringEventId) {
    newBookingData.recurringEventId = reqBody.recurringEventId;
  }

  let originalBookingUpdateDataForCancellation: Prisma.BookingUpdateArgs | undefined;

  if (originalRescheduledBooking) {
    // Horário personalizado e processamento são definidos para a nova reserva.
    const {
      nexusCustomEnd: _customEnd,
      nexusProcessing: _processing,
      ...inheritedMetadata
    } = (
      originalRescheduledBooking.metadata && typeof originalRescheduledBooking.metadata === "object"
        ? originalRescheduledBooking.metadata
        : {}
    ) as Prisma.JsonObject;
    newBookingData.metadata = {
      ...inheritedMetadata,
      ...(persistedMetadata ?? reqBody.metadata),
    };
    newBookingData.paid = originalRescheduledBooking.paid;
    newBookingData.fromReschedule = originalRescheduledBooking.uid;
    if (originalRescheduledBooking.uid && !evt.seatsPerTimeSlot && !eventType.eventTypeData.seatsPerTimeSlot) {
      newBookingData.cancellationReason = input.rescheduleReason;
    }
    // Reschedule logic with booking with seats
    if (
      newBookingData.attendees?.createMany?.data &&
      eventType?.eventTypeData?.seatsPerTimeSlot &&
      input.bookerEmail
    ) {
      newBookingData.attendees.createMany.data = attendeesData.filter(
        (attendee) => attendee.email === input.bookerEmail
      );
    }

    if (originalRescheduledBooking.recurringEventId) {
      newBookingData.recurringEventId = originalRescheduledBooking.recurringEventId;
    }

    if (!evt.seatsPerTimeSlot && originalRescheduledBooking?.uid) {
      originalBookingUpdateDataForCancellation = {
        where: {
          id: originalRescheduledBooking.id,
        },
        data: {
          rescheduled: true,
          status: BookingStatus.CANCELLED,
          rescheduledBy: rescheduledBy,
        },
      };
    }
  }

  if (evt.seatsPerTimeSlot) {
    // Record provenance before seats move or the host changes the available options.
    const metadata = newBookingData.metadata;
    // Only a value proven to come from the event type or the default video counts as collective.
    const fromHost =
      !!evt.location &&
      (evt.location === userMetadata.safeParse(eventType.organizerUser.metadata).data?.defaultConferencingApp
        ?.appLink ||
        sharedSeatLocation(evt.location, null, undefined, {
          eventType: { locations: eventType.eventTypeData.locations },
          seats: [],
        }) === evt.location);
    newBookingData.metadata = {
      ...(metadata && typeof metadata === "object" && !Array.isArray(metadata) ? metadata : {}),
      nexusSeatLocationSource: fromHost ? "booking" : "seat",
    };
  }

  return {
    newBookingData,
    originalBookingUpdateDataForCancellation,
  };
}

export type Booking = Awaited<ReturnType<typeof createBooking>>;
