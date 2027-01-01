import type { TFunction } from "i18next";
import type { EventStatus } from "ics";

import type { CalendarEvent } from "@calcom/types/Calendar";

import generateIcsString from "./generateIcsString";

export enum GenerateIcsRole {
  ATTENDEE = "attendee",
  ORGANIZER = "organizer",
}

export default function generateIcsFile({
  calEvent,
  role,
  status,
  t,
}: {
  calEvent: CalendarEvent;
  role: GenerateIcsRole;
  status: EventStatus;
  t?: TFunction;
}) {
  // O365 deletes emails if the calendar event is selected. Currently no option to disable this on the web
  if (
    role !== GenerateIcsRole.ATTENDEE &&
    calEvent.destinationCalendar &&
    calEvent.destinationCalendar[0]?.integration === "office365_calendar"
  )
    return null;

  // Cancelamento de série marcada: o texto fala das datas canceladas; o ICS fala do convite enviado.
  let event = calEvent;
  if (status === "CANCELLED" && calEvent.nexusSeriesIcs !== undefined) {
    if (!calEvent.nexusSeriesIcs) return null;
    event = { ...calEvent, ...calEvent.nexusSeriesIcs, recurringEvent: undefined };
  }

  return {
    filename: "event.ics",
    content: generateIcsString({
      event,
      status,
      t,
    }),
    method: status === "CANCELLED" ? "CANCEL" : "REQUEST",
  };
}
