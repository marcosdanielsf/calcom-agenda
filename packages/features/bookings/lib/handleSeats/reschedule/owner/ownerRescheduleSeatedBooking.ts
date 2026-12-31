// eslint-disable-next-line no-restricted-imports
import type EventManager from "@calcom/features/bookings/lib/EventManager";

import type { createLoggerWithEventDetails } from "../../../handleNewBooking/logger";
import type { NewTimeSlotBooking, SeatedBooking, RescheduleSeatedBookingObject } from "../../types";
import combineTwoSeatedBookings from "./combineTwoSeatedBookings";
import moveSeatedBookingToNewTimeSlot from "./moveSeatedBookingToNewTimeSlot";

const ownerRescheduleSeatedBooking = async (
  rescheduleSeatedBookingObject: RescheduleSeatedBookingObject,
  newTimeSlotBooking: NewTimeSlotBooking | null,
  seatedBooking: SeatedBooking,
  eventManager: EventManager,
  loggerWithEventDetails: ReturnType<typeof createLoggerWithEventDetails>
) => {
  const { originalRescheduledBooking, tAttendees } = rescheduleSeatedBookingObject;
  const { evt } = rescheduleSeatedBookingObject;

  if (newTimeSlotBooking) {
    return combineTwoSeatedBookings(
      rescheduleSeatedBookingObject,
      seatedBooking,
      newTimeSlotBooking,
      eventManager,
      loggerWithEventDetails
    );
  }

  const webhookAttendees = (originalRescheduledBooking?.attendees ?? []).map((attendee) => ({
    name: attendee.name,
    email: attendee.email,
    phoneNumber: attendee.phoneNumber ?? undefined,
    timeZone: attendee.timeZone,
    language: { translate: tAttendees, locale: attendee.locale ?? "en" },
  }));
  // The shared event also reaches calendar descriptions and participant emails.
  evt.attendees = webhookAttendees.map(({ phoneNumber: _phone, ...person }) => person);
  const resultBooking = await moveSeatedBookingToNewTimeSlot(
    rescheduleSeatedBookingObject,
    seatedBooking,
    eventManager,
    loggerWithEventDetails
  );
  return { resultBooking, webhookAttendees };
};

export default ownerRescheduleSeatedBooking;
