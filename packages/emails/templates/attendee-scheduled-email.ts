import {
  hasSeatLocationSource,
  legacyLocationSeats,
  sharedSeatLocation,
} from "@calcom/features/bookings/lib/get-booking";
import { SystemField } from "@calcom/lib/bookings/SystemField";
import { getRichDescription } from "@calcom/lib/CalEventParser";
import { dbReadResponseSchema } from "@calcom/lib/dbReadResponseSchema";
import { getReplyToHeader } from "@calcom/lib/getReplyToHeader";
import { TimeFormat } from "@calcom/lib/timeFormat";
import prisma from "@calcom/prisma";
import { eventTypeBookingFields } from "@calcom/prisma/zod-utils";
import type { CalendarEvent, Person } from "@calcom/types/Calendar";
import type { TFunction } from "i18next";
import { default as cloneDeep } from "lodash/cloneDeep";
import generateIcsFile, { GenerateIcsRole } from "../lib/generateIcsFile";
import renderEmail from "../src/renderEmail";
import BaseEmail from "./_base-email";

export default class AttendeeScheduledEmail extends BaseEmail {
  calEvent: CalendarEvent;
  attendee: Person;
  showAttendees: boolean | undefined;
  t: TFunction;

  private readonly seatFields?: CalendarEvent["userFieldsResponses"];

  constructor(calEvent: CalendarEvent, attendee: Person, showAttendees?: boolean | undefined) {
    super();
    let shouldShowAttendees: boolean;
    if (showAttendees !== undefined) {
      shouldShowAttendees = showAttendees;
    } else if (calEvent.seatsPerTimeSlot) {
      shouldShowAttendees = calEvent.seatsShowAttendees ?? false;
    } else {
      shouldShowAttendees = true;
    }

    if (calEvent.seatsPerTimeSlot) {
      // The same event can be reused for a whole class, including its first attendee's answers.
      this.seatFields = calEvent.userFieldsResponses;
      this.calEvent = {
        ...calEvent,
        title: calEvent.type,
        location: null,
        description: null,
        cancellationReason: calEvent.isWholeBookingChange ? calEvent.cancellationReason : null,
        rejectionReason: null,
        rescheduledBy: undefined,
        additionalNotes: null,
        customInputs: null,
        responses: null,
        userFieldsResponses: null,
        attendeeSeatId: undefined,
        attendees: shouldShowAttendees
          ? calEvent.attendees.map(({ bookingSeat: _seat, phoneNumber: _phone, ...person }) => person)
          : [attendee],
      };
    } else {
      this.calEvent = calEvent;
    }
    this.name = "SEND_BOOKING_CONFIRMATION";
    this.attendee = attendee;
    this.t = attendee.language.translate;
  }

  public async sendEmail() {
    let event = this.calEvent;
    if (event.uid) {
      const booking = await prisma.booking.findUnique({
        where: { uid: event.uid },
        select: {
          metadata: true,
          id: true,
          responses: true,
          location: true,
          _count: { select: { seatsReferences: true } },
          eventType: { select: { title: true, description: true, bookingFields: true, locations: true } },
          seatsReferences: {
            where: { attendee: { email: { equals: this.attendee.email, mode: "insensitive" }, booking: { uid: event.uid } } },
            select: { referenceUid: true, data: true, attendee: { select: { email: true } } },
            take: 2,
          },
        },
      });
      // Seats may have been turned off since: the booking's own seats still make it a class.
      if (booking && (event.seatsPerTimeSlot || booking._count.seatsReferences)) {
        if (!event.seatsPerTimeSlot) {
          // The constructor did not strip this one. Copy, because other emails share the object.
          this.seatFields = event.userFieldsResponses;
          const { bookingSeat: _seat, phoneNumber: _phone, ...recipient } = this.attendee;
          event = this.calEvent = {
            ...event,
            attendees: [recipient],
            cancellationReason: event.isWholeBookingChange ? event.cancellationReason : null,
            rescheduledBy: undefined,
            location: null,
            description: null,
            additionalNotes: null,
            customInputs: null,
            responses: null,
            userFieldsResponses: null,
          };
        }
        const [candidate] = booking.seatsReferences;
        const seat = booking.seatsReferences.length === 1 &&
          candidate.attendee.email.toLowerCase() === this.attendee.email.toLowerCase() ? candidate : null;
        const data = seat?.data as { description?: string; responses?: Record<string, unknown> } | null;
        event.title = booking.eventType?.title ?? event.type;
        event.description = booking.eventType?.description;
        event.location =
          sharedSeatLocation(booking.location, booking.metadata, data?.responses, {
            ...booking,
            seats: await legacyLocationSeats(booking),
          }) ?? (event.isWholeBookingChange && hasSeatLocationSource(booking.metadata) ? event.location : null);
        event.attendeeSeatId = seat?.referenceUid;
        if (!event.hideCalendarNotes) {
          event.additionalNotes = data?.description;
          event.userFieldsResponses = {};
          const fields = eventTypeBookingFields.safeParse(booking.eventType?.bookingFields);
          for (const [key, value] of Object.entries(data?.responses ?? {})) {
            if (SystemField.safeParse(key).success) continue;
            const field = fields.success ? fields.data.find((item) => item.name === key) : undefined;
            const original = this.seatFields?.[key];
            if (field?.hidden || original?.isHidden) continue;
            const label = original?.label || field?.label || field?.defaultLabel;
            const answer = dbReadResponseSchema.safeParse(value);
            if (label && answer.success) event.userFieldsResponses[key] = { label, value: answer.data };
          }
        }
      }
    }
    return super.sendEmail();
  }

  protected async getNodeMailerPayload(): Promise<Record<string, unknown>> {
    const clonedCalEvent = cloneDeep(this.calEvent);

    return {
      icalEvent: generateIcsFile({
        calEvent: this.calEvent,
        role: GenerateIcsRole.ATTENDEE,
        status: "CONFIRMED",
      }),
      to: `${this.attendee.name} <${this.attendee.email}>`,
      from: `${this.calEvent.organizer.name} <${this.getMailerOptions().from}>`,
      ...getReplyToHeader(
        this.calEvent,
        this.calEvent.attendees.filter(({ email }) => email !== this.attendee.email).map(({ email }) => email)
      ),
      subject: `${this.calEvent.title}`,
      html: await this.getHtml(clonedCalEvent, this.attendee),
      text: this.getTextBody(),
    };
  }

  async getHtml(calEvent: CalendarEvent, attendee: Person) {
    return await renderEmail("AttendeeScheduledEmail", {
      calEvent,
      attendee,
    });
  }

  protected getTextBody(title = "", subtitle = "emailed_you_and_any_other_attendees"): string {
    return `
${this.t(
  title
    ? title
    : this.calEvent.recurringEvent?.count
      ? "your_event_has_been_scheduled_recurring"
      : "your_event_has_been_scheduled"
)}
${this.t(subtitle)}

${getRichDescription(this.calEvent, this.t)}
`.trim();
  }

  protected getTimezone(): string {
    return this.attendee.timeZone;
  }

  protected getLocale(): string {
    return this.attendee.language.locale;
  }

  protected getInviteeStart(format: string) {
    return this.getFormattedRecipientTime({
      time: this.calEvent.startTime,
      format,
    });
  }

  protected getInviteeEnd(format: string) {
    return this.getFormattedRecipientTime({
      time: this.calEvent.endTime,
      format,
    });
  }

  public getFormattedDate() {
    const inviteeTimeFormat = this.calEvent.organizer.timeFormat || TimeFormat.TWELVE_HOUR;

    return `${this.getInviteeStart(inviteeTimeFormat)} - ${this.getInviteeEnd(inviteeTimeFormat)}, ${this.t(
      this.getInviteeStart("dddd").toLowerCase()
    )}, ${this.t(this.getInviteeStart("MMMM").toLowerCase())} ${this.getInviteeStart("D, YYYY")}`;
  }
}
