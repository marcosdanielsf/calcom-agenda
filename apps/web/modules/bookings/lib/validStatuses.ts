export const validStatuses = ["upcoming", "recurring", "past", "cancelled", "unconfirmed"] as const;

export function nexusBookingStatusKey(booking: {
  status: string;
  metadata?: unknown;
  rescheduled?: boolean | null;
  attendees: readonly { id: number; noShow: boolean | null }[];
  eventType?: { seatsPerTimeSlot?: number | null } | null;
}) {
  if (booking.status === "CANCELLED") return "cancelled";
  if (booking.status === "REJECTED") return "rejected";
  if (booking.status === "PENDING") return "unconfirmed";
  if (booking.status !== "ACCEPTED" || booking.rescheduled || booking.eventType?.seatsPerTimeSlot)
    return null;

  // The first attendee is the booker. A guest missing the meeting does not change the booker's status.
  const booker = booking.attendees.reduce<(typeof booking.attendees)[number] | undefined>(
    (first, attendee) => (!first || attendee.id < first.id ? attendee : first),
    undefined
  );
  if (booker?.noShow === true) return "agenda_booking_no_show";
  const metadata = booking.metadata;
  if (
    booker?.noShow === false &&
    metadata &&
    typeof metadata === "object" &&
    "nexusAttendedBookerId" in metadata &&
    metadata.nexusAttendedBookerId === booker.id
  )
    return "agenda_booking_attended";
  return null;
}

export type BookingListingStatus = (typeof validStatuses)[number];
