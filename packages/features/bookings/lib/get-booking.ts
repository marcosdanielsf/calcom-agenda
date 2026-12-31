import { bookingResponsesDbSchema } from "@calcom/features/bookings/lib/getBookingResponsesSchema";
import slugify from "@calcom/lib/slugify";
import type { PrismaClient } from "@calcom/prisma";
import prisma from "@calcom/prisma";
import type { Prisma } from "@calcom/prisma/client";

type BookingSelect = {
  description: true;
  customInputs: true;
  attendees: {
    select: {
      email: true;
      name: true;
    };
  };
  location: true;
};

// Backward Compatibility for booking created before we had managed booking questions
function getResponsesFromOldBooking(
  rawBooking: Prisma.BookingGetPayload<{
    select: BookingSelect;
  }>
) {
  const customInputs = rawBooking.customInputs || {};
  const responses = Object.keys(customInputs).reduce((acc, label) => {
    acc[slugify(label) as keyof typeof acc] = customInputs[label as keyof typeof customInputs];
    return acc;
  }, {});
  return {
    // It is possible to have no attendees in a booking when the booking is cancelled.
    name: rawBooking.attendees[0]?.name || "Nameless",
    email: rawBooking.attendees[0]?.email || "",
    guests: rawBooking.attendees.slice(1).map((attendee) => {
      return attendee.email;
    }),
    notes: rawBooking.description || "",
    location: {
      value: rawBooking.location || "",
      optionValue: rawBooking.location || "",
    },
    ...responses,
  };
}

async function getBooking(prisma: PrismaClient, uid: string, isSeatedEvent?: boolean) {
  const rawBooking = await prisma.booking.findUnique({
    where: {
      uid,
    },
    select: {
      id: true,
      uid: true,
      startTime: true,
      endTime: true,
      description: true,
      customInputs: true,
      responses: true,
      smsReminderNumber: true,
      location: true,
      eventTypeId: true,
      status: true,
      userId: true,
      eventType: {
        select: {
          disableRescheduling: true,
          minimumRescheduleNotice: true,
        },
      },
      attendees: {
        select: {
          email: true,
          name: true,
          bookingSeat: { select: { id: true, referenceUid: true } },
        },
        orderBy: {
          id: "asc",
        },
      },
      user: {
        select: {
          id: true,
          username: true,
        },
      },
    },
  });

  if (!rawBooking) {
    return rawBooking;
  }

  const booking = getBookingWithResponses(rawBooking, isSeatedEvent);

  if (booking) {
    // @NOTE: had to do this because Server side cant return [Object objects]
    // probably fixable with json.stringify -> json.parse
    booking.startTime = (booking?.startTime as Date)?.toISOString() as unknown as Date;
    booking.endTime = (booking?.endTime as Date)?.toISOString() as unknown as Date;
  }

  return booking;
}

export type GetBookingType = Awaited<ReturnType<typeof getBooking>>;

export const getBookingWithResponses = <
  T extends Prisma.BookingGetPayload<{
    select: BookingSelect & {
      responses: true;
    };
  }>,
>(
  booking: T,
  isSeatedEvent?: boolean
) => {
  return {
    ...booking,
    responses: isSeatedEvent ? booking.responses : booking.responses || getResponsesFromOldBooking(booking),
  } as Omit<T, "responses"> & { responses: Record<string, any> };
};

export default getBooking;

// Phone and attendee-address locations can be copied from the first seat's form.
export function seatOptionValue(responses: unknown) {
  const field = responses && typeof responses === "object" && "location" in responses && responses.location;
  return field && typeof field === "object" && "optionValue" in field && typeof field.optionValue === "string"
    ? field.optionValue || null
    : null;
}

export function editedSeatLocationMetadata(seatsPerTimeSlot?: number | null): Record<string, string> {
  return seatsPerTimeSlot ? { nexusSeatLocationSource: "booking" } : {};
}

export function hasSeatLocationSource(metadata: unknown): metadata is { nexusSeatLocationSource: unknown } {
  return !!metadata && typeof metadata === "object" && "nexusSeatLocationSource" in metadata;
}

type SeatLocationContext = {
  responses?: unknown;
  eventType?: { locations?: unknown } | null;
  seats: { data?: unknown }[];
};

export async function legacyLocationSeats(booking: {
  id?: number;
  uid?: string;
  metadata?: unknown;
  location?: string | null;
  responses?: unknown;
}) {
  if (
    !booking.location ||
    hasSeatLocationSource(booking.metadata) ||
    seatOptionValue(booking.responses) === booking.location
  ) return [];
  if (!booking.uid && !booking.id) return [];
  return prisma.bookingSeat.findMany({
    where: booking.uid ? { booking: { uid: booking.uid } } : { bookingId: booking.id },
    select: { data: true },
  });
}

export function sharedSeatLocation(
  location: string | null,
  metadata: unknown,
  ownResponses?: unknown,
  legacy?: SeatLocationContext
) {
  const own = seatOptionValue(ownResponses);
  if (hasSeatLocationSource(metadata)) {
    return metadata.nexusSeatLocationSource === "booking" ? location : own;
  }
  if (!location || !legacy) return own;

  // Unmarked bookings predate the class rule, so the stored value may be a participant's.
  if (location.startsWith("integrations:")) return location;

  const options = legacy.eventType?.locations;
  const configured = Array.isArray(options) && options.some((option) => {
    if (typeof option?.type !== "string") return false;
    if (option.type === "inPerson") return option.address === location;
    if (option.type === "userPhone") return option.hostPhoneNumber === location;
    if (option.type === "link") return option.link === location;
    return (option.type.startsWith("integrations:") || option.type === "conferencing") &&
      [option.type, option.link, option.hostDefault].includes(location);
  });
  return configured ? location : own;
}

/** Location that may leave the server for a booking, for payloads built from the stored row. */
export async function seatSafeLocation(booking: {
  id?: number;
  uid?: string;
  location?: string | null;
  metadata?: unknown;
  responses?: unknown;
  eventType?: { seatsPerTimeSlot?: number | null; locations?: unknown } | null;
  seatsReferences?: unknown[];
}) {
  const location = booking.location ?? null;
  if (!location) return location;
  // The class may have had its seats turned off after this booking was made.
  const seated =
    !!booking.eventType?.seatsPerTimeSlot ||
    (booking.seatsReferences ??
      (await prisma.bookingSeat.findMany({
        where: booking.uid ? { booking: { uid: booking.uid } } : { bookingId: booking.id },
        select: { id: true },
        take: 1,
      }))).length > 0;
  if (!seated) return location;
  return sharedSeatLocation(location, booking.metadata, undefined, {
    eventType: booking.eventType,
    seats: await legacyLocationSeats(booking),
  });
}

export async function managedSeatEventIds(client: PrismaClient, userId: number, eventIds?: number[]) {
  const members = {
    some: { userId, accepted: true, role: { in: ["ADMIN", "OWNER"] } },
  } satisfies Prisma.MembershipListRelationFilter;
  const team = { OR: [{ members }, { parent: { members } }] };
  const events = await client.eventType.findMany({
    where: {
      ...(eventIds ? { id: { in: eventIds } } : { seatsPerTimeSlot: { gt: 0 } }),
      OR: [
        { userId },
        { hosts: { some: { userId } } },
        { users: { some: { id: userId } } },
        { team },
        { parent: { team } },
        { teamId: null, owner: { organization: { members } } },
      ],
    },
    select: { id: true },
  });
  return new Set(events.map(({ id }) => id));
}

export async function canManageSeatBooking(
  organizerId: number | null | undefined,
  eventTypeId: number | null | undefined,
  userId?: number | null
) {
  if (!userId) return false;
  const manager =
    !!eventTypeId &&
    organizerId !== userId &&
    (await managedSeatEventIds(prisma, userId, [eventTypeId])).has(eventTypeId);
  return seatVisibility(organizerId, { id: userId }, manager).canManage;
}

export function seatVisibility(
  organizerId: number | null | undefined,
  user: { id?: number; email?: string | null } | null | undefined,
  eventManager: boolean,
  showAttendees?: boolean | null,
  referenceUid?: string
) {
  const canManage = !!user?.id && (organizerId === user.id || eventManager);
  const owns = (email: string, uid?: string) =>
    referenceUid ? referenceUid === uid : !!user?.email && user.email.toLowerCase() === email.toLowerCase();
  return {
    canManage,
    owns,
    visible: (email: string, uid?: string) => canManage || !!showAttendees || owns(email, uid),
  };
}

export function sharedSeatMetadata(metadata: unknown) {
  if (
    metadata &&
    typeof metadata === "object" &&
    "videoCallUrl" in metadata &&
    typeof metadata.videoCallUrl === "string" &&
    /^https?:\/\//i.test(metadata.videoCallUrl)
  ) {
    return { videoCallUrl: metadata.videoCallUrl };
  }
  return null;
}

export function sharedSeatFields(
  booking: {
    cancellationReason?: string | null;
    rejectionReason?: string | null;
    status?: string;
    location?: string | null;
    responses?: Prisma.JsonValue;
    metadata?: unknown;
    eventType?: { locations?: unknown; title?: string } | null;
  },
  ownResponses?: unknown,
  seats: SeatLocationContext["seats"] = []
) {
  return {
    location: sharedSeatLocation(booking.location ?? null, booking.metadata, ownResponses, { ...booking, seats }),
    title: booking.eventType?.title ?? "",
    metadata: sharedSeatMetadata(booking.metadata),
    description: null,
    responses: {},
    customInputs: null,
    smsReminderNumber: null,
    cancellationReason: sharedSeatReason(booking),
    rejectionReason: booking.status === "REJECTED" ? booking.rejectionReason ?? null : null,
    cancelledBy: null,
    rescheduledBy: null,
  };
}

export function sharedSeatReason(booking: { metadata?: unknown; cancellationReason?: string | null }) {
  const metadata = booking.metadata;
  if (!metadata || typeof metadata !== "object" || !("nexusSeatReasonSource" in metadata)) return null;
  return metadata.nexusSeatReasonSource === "booking" ? booking.cancellationReason ?? null : null;
}

export const handleSeatsEventTypeOnBooking = async (
  eventType: {
    locations?: unknown;
    title?: string;
    seatsPerTimeSlot?: number | null;
    seatsShowAttendees: boolean | null;
    seatsShowAvailabilityCount: boolean | null;
    [x: string | number | symbol]: unknown;
  },
  bookingInfo: Partial<
    Prisma.BookingGetPayload<{
      select: {
        id: true;
        location: true;
        metadata: true;
        responses: true;
        description: true;
        title: true;
        customInputs: true;
        smsReminderNumber: true;
        attendees: { select: { name: true; email: true; phoneNumber: true } };
        seatsReferences: { select: { referenceUid: true } };
      };
    }>
  >,
  seatReferenceUid?: string,
  isHost?: boolean,
  viewerEmail?: string | null
) => {
  const seats = !isHost || seatReferenceUid ? await legacyLocationSeats(bookingInfo) : [];
  if (!isHost) {
    Object.assign(bookingInfo, sharedSeatFields({ ...bookingInfo, eventType }, undefined, seats), {
      tracking: null,
      assignmentReason: [],
    });
  }
  bookingInfo.responses ??= {};
  const candidate =
    (seatReferenceUid || (!isHost && viewerEmail)) && bookingInfo.id
      ? await prisma.bookingSeat.findFirst({
          where: {
            bookingId: bookingInfo.id,
            ...(seatReferenceUid
              ? { referenceUid: seatReferenceUid }
              : { attendee: { email: { equals: viewerEmail ?? "", mode: "insensitive" }, bookingId: bookingInfo.id } }),
          },
          select: {
            data: true,
            referenceUid: true,
            attendee: { select: { email: true, phoneNumber: true } },
          },
        })
      : null;
  const seat = seatReferenceUid || candidate?.attendee.email.toLowerCase() === viewerEmail?.toLowerCase()
    ? candidate
    : null;
  if (seat) {
    const data = seat.data as { description?: string; responses?: Prisma.JsonValue } | null;
    bookingInfo.description = data?.description ?? null;
    const responses = bookingResponsesDbSchema.parse(data?.responses ?? {});
    const shared = isHost
      ? sharedSeatLocation(bookingInfo.location ?? null, bookingInfo.metadata, undefined, {
          responses: bookingInfo.responses,
          eventType,
          seats,
        })
      : bookingInfo.location;
    if (shared) delete responses.location;
    else bookingInfo.location = seatOptionValue(responses) ?? bookingInfo.location ?? null;
    bookingInfo.responses = responses;
  }

  if (!isHost) {
    // A visible roster does not grant access to other seats or their reminder numbers.
    const access = seatVisibility(null, null, false, eventType.seatsShowAttendees, seat?.referenceUid);
    bookingInfo.seatsReferences = seat ? [{ referenceUid: seat.referenceUid }] : [];
    const own = bookingInfo.attendees?.find(
      (person) =>
        seat && person.email === seat.attendee.email && person.phoneNumber === seat.attendee.phoneNumber
    );
    bookingInfo.attendees = (bookingInfo.attendees ?? [])
      .filter((person) => access.visible(person.email, person === own ? seat?.referenceUid : undefined))
      .map((person) => (person === own ? person : { ...person, phoneNumber: null }));
  }
  return bookingInfo;
};

export const getBookingForReschedule = async (uid: string, userId?: number) => {
  let rescheduleUid: string | null = null;
  const theBooking = await prisma.booking.findUnique({
    where: {
      uid,
    },
    select: {
      id: true,
      userId: true,
      eventTypeId: true,
      eventType: {
        select: {
          seatsPerTimeSlot: true,
        },
      },
    },
  });
  let bookingSeatReferenceUid: number | null = null;

  // If no booking is found via the uid, it's probably a booking seat
  // that its being rescheduled, which we query next.
  let isSeatHost = false;
  let seatMetadata: Prisma.JsonValue | undefined;
  let seatLocations: Prisma.JsonValue | undefined;
  let bookingSeatData: {
    description?: string;
    responses: Prisma.JsonValue;
  } | null = null;
  if (!theBooking) {
    const bookingSeat = await prisma.bookingSeat.findFirst({
      where: {
        referenceUid: uid,
      },
      select: {
        id: true,
        data: true,
        booking: {
          select: {
            uid: true,
            userId: true,
            eventTypeId: true,
            metadata: true,
            eventType: { select: { locations: true, hosts: { select: { userId: true } } } },
          },
        },
      },
    });
    if (bookingSeat) {
      bookingSeatData = bookingSeat.data as unknown as {
        description?: string;
        responses: Prisma.JsonValue;
      };
      seatMetadata = bookingSeat.booking.metadata;
      seatLocations = bookingSeat.booking.eventType?.locations;
      bookingSeatReferenceUid = bookingSeat.id;
      rescheduleUid = bookingSeat.booking.uid;
      isSeatHost =
        userId !== undefined &&
        (!!bookingSeat.booking.eventType?.hosts.some((host) => host.userId === userId) ||
          (await canManageSeatBooking(bookingSeat.booking.userId, bookingSeat.booking.eventTypeId, userId)));
    }
  }

  // If we have the booking and not bookingSeat, we need to make sure the booking belongs to the userLoggedIn
  // Otherwise, we return null here.
  let hasOwnershipOnBooking = false;
  if (theBooking?.eventType?.seatsPerTimeSlot) {
    if (!(await canManageSeatBooking(theBooking.userId, theBooking.eventTypeId, userId))) return null;
    hasOwnershipOnBooking = true;
  }

  // If we don't have a booking and no rescheduleUid, the ID is invalid,
  // and we return null here.
  if (!theBooking && !rescheduleUid) return null;

  const booking = await getBooking(prisma, rescheduleUid || uid, !!bookingSeatReferenceUid);

  if (!booking) return null;

  if (!bookingSeatReferenceUid && !hasOwnershipOnBooking && booking.attendees.some((a) => a.bookingSeat)) {
    if (!(await canManageSeatBooking(booking.userId, booking.eventTypeId, userId))) return null;
    hasOwnershipOnBooking = true;
  }

  if (bookingSeatReferenceUid) {
    const own = booking.attendees.find(
      ({ bookingSeat }) => bookingSeat?.id === bookingSeatReferenceUid && bookingSeat.referenceUid === uid
    );
    if (!own) return null;
    const shared = sharedSeatLocation(booking.location, seatMetadata, undefined, {
      responses: booking.responses,
      eventType: { locations: seatLocations },
      seats: await legacyLocationSeats({ ...booking, metadata: seatMetadata }),
    });
    booking.attendees = [own];
    booking.description = bookingSeatData?.description ?? null;
    booking.responses = bookingResponsesDbSchema.parse(bookingSeatData?.responses ?? {});
    if (shared) delete booking.responses.location;
    if (!isSeatHost) {
      booking.smsReminderNumber = null;
      booking.customInputs = null;
      booking.location = shared ?? seatOptionValue(booking.responses);
    }
  }
  return {
    ...booking,
    attendees: hasOwnershipOnBooking ? [] : booking.attendees,
  };
};

/**
 * Should only get booking attendees length for seated events
 * @param uid
 * @returns booking with masked attendee emails
 */
export const getBookingForSeatedEvent = async (uid: string) => {
  const booking = await prisma.booking.findUnique({
    where: {
      uid,
    },
    select: {
      id: true,
      uid: true,
      startTime: true,
      endTime: true,
      status: true,
      userId: true,
      attendees: {
        select: {
          id: true,
        },
      },
      eventTypeId: true,
      user: {
        select: {
          id: true,
          username: true,
        },
      },
    },
  });

  if (!booking || booking.eventTypeId === null) return null;

  // Validate booking event type has seats enabled
  const eventType = await prisma.eventType.findUnique({
    where: {
      id: booking.eventTypeId,
    },
    select: {
      seatsPerTimeSlot: true,
    },
  });
  if (!eventType || eventType.seatsPerTimeSlot === null) return null;

  const result: GetBookingType = {
    ...booking,
    // @NOTE: had to do this because Server side cant return [Object objects]
    startTime: booking.startTime.toISOString() as unknown as Date,
    endTime: booking.endTime.toISOString() as unknown as Date,
    description: null,
    customInputs: null,
    responses: {},
    smsReminderNumber: null,
    location: null,
    eventType: {
      disableRescheduling: false,
      minimumRescheduleNotice: null,
    },
    // mask attendee emails for seated events
    attendees: booking.attendees.map((attendee) => ({
      ...attendee,
      email: "",
      name: "",
      bookingSeat: null,
    })),
  };
  return result;
};

export const getMultipleDurationValue = (
  multipleDurationConfig: number[] | undefined,
  queryDuration: string | string[] | undefined,
  defaultValue: number
) => {
  if (!multipleDurationConfig) return null;
  if (multipleDurationConfig.includes(Number(queryDuration))) return Number(queryDuration);
  return defaultValue;
};
