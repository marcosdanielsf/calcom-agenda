import { cloneDeep } from "lodash";

import { sendRescheduledSeatEmailAndSMS } from "@calcom/emails/email-manager";
import { CalendarEventBuilder } from "@calcom/features/CalendarEventBuilder";
import type EventManager from "@calcom/features/bookings/lib/EventManager";
import { getTranslation } from "@calcom/i18n/server";
import logger from "@calcom/lib/logger";
import prisma from "@calcom/prisma";
import type { Person, CalendarEvent } from "@calcom/types/Calendar";

import { moveClassSeat } from "../../../handleNewBooking/createBooking";
import { findBookingQuery } from "../../../handleNewBooking/findBookingQuery";
import lastAttendeeDeleteBooking from "../../lib/lastAttendeeDeleteBooking";
import type { RescheduleSeatedBookingObject, SeatAttendee, NewTimeSlotBooking } from "../../types";

const attendeeRescheduleSeatedBooking = async (
  rescheduleSeatedBookingObject: RescheduleSeatedBookingObject,
  seatAttendee: SeatAttendee,
  newTimeSlotBooking: NewTimeSlotBooking | null,
  originalBookingEvt: CalendarEvent,
  eventManager: EventManager
) => {
  const { tAttendees, bookingSeat, bookerEmail, evt, eventType } = rescheduleSeatedBookingObject;
  let { originalRescheduledBooking } = rescheduleSeatedBookingObject;

  seatAttendee["language"] = { translate: tAttendees, locale: bookingSeat?.attendee.locale ?? "en" };

  // Set attendeeSeatId so that reschedule/cancel links in emails use seatUid instead of bookingUid
  evt.attendeeSeatId = bookingSeat?.referenceUid;

  const move = rescheduleSeatedBookingObject.classMove;
  const notify = async (event: CalendarEvent) => {
    if (rescheduleSeatedBookingObject.noEmail) return;
    try {
      await sendRescheduledSeatEmailAndSMS(event, seatAttendee as Person, eventType.metadata);
    } catch (error) {
      if (!move) throw error;
      logger.warn("Class seat notification failed after transfer", {
        destinationUid: event.uid,
        attendeeId: move.attendeeId,
      });
    }
  };
  if (move) {
    const source = originalRescheduledBooking;
    const syncSource = async () => {
      if (!source?.references.length) return;
      let operation = "read_attendees";
      try {
        const remaining = await prisma.attendee.findMany({
          where: { bookingId: source.id },
          select: { email: true, name: true, timeZone: true, locale: true },
        });
        const sourceEvent = {
          ...originalBookingEvt,
          uid: source.uid,
          attendees: remaining.map(({ locale, ...person }) => ({
            ...person,
            language: { translate: tAttendees, locale: locale ?? "en" },
          })),
        };
        operation = "remove_empty_class";
        if (!(await lastAttendeeDeleteBooking(source, remaining, sourceEvent))) {
          operation = "update_attendees";
          await eventManager.updateCalendarAttendees(sourceEvent, source, true);
        }
      } catch (error) {
        // The seat has already moved. A retry would conflict with the committed destination.
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        logger.warn("Class source calendar sync failed after seat transfer", {
          bookingId: source.id,
          sourceUid: source.uid,
          attendeeId: move.attendeeId,
          operation,
          error: error instanceof Error && /^[\w.]{1,64}$/.test(error.name) ? error.name : "UnknownError",
          code:
            typeof code === "number" || (typeof code === "string" && /^[\w-]{1,40}$/.test(code))
              ? code
              : undefined,
        });
      }
    };
    if (!newTimeSlotBooking) {
      // The first-seat writer creates the destination and moves the seat in one transaction.
      move.syncSource = syncSource;
      move.notify = notify;
      return null;
    }
    await prisma.$transaction((tx) => moveClassSeat(tx, move, newTimeSlotBooking.id));
    await syncSource();
  } else if (originalBookingEvt && originalRescheduledBooking) {
    // Event would probably be deleted so we first check than instead of updating references
    const filteredAttendees = originalRescheduledBooking?.attendees.filter((attendee) => {
      return attendee.email !== bookerEmail;
    });
    const deletedReference = await lastAttendeeDeleteBooking(
      originalRescheduledBooking,
      filteredAttendees,
      originalBookingEvt
    );

    if (!deletedReference) {
      await eventManager.updateCalendarAttendees(originalBookingEvt, originalRescheduledBooking);
    }
  }

  // If there is no booking then remove the attendee from the old booking and create a new one
  if (!newTimeSlotBooking) {
    await prisma.attendee.delete({
      where: {
        id: seatAttendee?.id,
      },
    });

    const originalBookingReferences = originalRescheduledBooking?.references;

    // We don't want to trigger rescheduling logic of the original booking
    originalRescheduledBooking = null;

    const evtWithVideoCallData = originalBookingReferences
      ? CalendarEventBuilder.fromEvent(evt).withVideoCallDataFromReferences(originalBookingReferences).build()
      : evt;

    await sendRescheduledSeatEmailAndSMS(
      { ...evtWithVideoCallData, uid: rescheduleSeatedBookingObject.uid },
      seatAttendee as Person,
      eventType.metadata
    );

    return null;
  }

  // Need to change the new seat reference and attendee record to remove it from the old booking and add it to the new booking
  // https://stackoverflow.com/questions/4980963/database-insert-new-rows-or-update-existing-ones
  if (!move && seatAttendee?.id && bookingSeat?.id) {
    await prisma.$transaction([
      prisma.attendee.update({
        where: {
          id: seatAttendee.id,
        },
        data: {
          bookingId: newTimeSlotBooking.id,
        },
      }),
      prisma.bookingSeat.update({
        where: {
          id: bookingSeat.id,
        },
        data: {
          bookingId: newTimeSlotBooking.id,
        },
      }),
    ]);
  }
  // Add the new attendees to the new time slot booking attendees
  for (const attendee of newTimeSlotBooking.attendees) {
    const translate = await getTranslation(attendee.locale ?? "en", "common");
    evt.attendees.push({
      email: attendee.email,
      name: attendee.name,
      timeZone: attendee.timeZone,
      language: { translate, locale: attendee.locale ?? "en" },
    });
  }

  const copyEvent = cloneDeep({ ...evt, uid: newTimeSlotBooking.uid, iCalUID: newTimeSlotBooking.iCalUID });

  await eventManager.updateCalendarAttendees(copyEvent, newTimeSlotBooking);

  const copyEventWithVideoCallData = newTimeSlotBooking.references
    ? CalendarEventBuilder.fromEvent(copyEvent).withVideoCallDataFromReferences(newTimeSlotBooking.references).build()
    : copyEvent;

  await notify(copyEventWithVideoCallData);
  const filteredAttendees = originalRescheduledBooking?.attendees.filter((attendee) => {
    return attendee.email !== bookerEmail;
  });
  if (!move) await lastAttendeeDeleteBooking(originalRescheduledBooking, filteredAttendees, originalBookingEvt);

  const foundBooking = await findBookingQuery(newTimeSlotBooking.id);

  return { ...foundBooking, seatReferenceUid: bookingSeat?.referenceUid };
};

export default attendeeRescheduleSeatedBooking;
