import { getDefaultEvent } from "@calcom/features/eventtypes/lib/defaultEvents";
import { isNexusServiceCollective } from "@calcom/features/eventtypes/lib/isNexusServiceCollective";
import { HttpError } from "@calcom/lib/http-error";
import { SchedulingType } from "@calcom/prisma/enums";
import { withReporting } from "@calcom/lib/sentryWrapper";
import type { InternalServiceCollective } from "../nexusServiceCollective";
import { getBookingFieldsWithSystemFields } from "../getBookingFields";
import { getEventTypesFromDB } from "./getEventTypesFromDB";

const _getEventType = async ({
  eventTypeId,
  eventTypeSlug,
  internalServiceCollective,
}: {
  eventTypeId: number;
  eventTypeSlug?: string;
  internalServiceCollective?: InternalServiceCollective;
}) => {
  if (!eventTypeId && !eventTypeSlug) {
    throw new HttpError({ statusCode: 400, message: "Either eventTypeId or eventTypeSlug must be provided" });
  }

  // handle dynamic user
  const eventType =
    !eventTypeId && !!eventTypeSlug ? getDefaultEvent(eventTypeSlug) : await getEventTypesFromDB(eventTypeId);
  if (eventType.metadata?.nexusBookingPaused === true) {
    throw new HttpError({ statusCode: 404, message: "event_type_not_found" });
  }
  if (isNexusServiceCollective(eventType.metadata) || internalServiceCollective) {
    const allowed =
      internalServiceCollective &&
      eventType.id === internalServiceCollective.eventTypeId &&
      eventType.teamId === internalServiceCollective.teamId &&
      eventType.metadata?.nexusCollectiveServiceId === internalServiceCollective.serviceId &&
      eventType.metadata?.nexusCollectivePageId === internalServiceCollective.pageId &&
      eventType.schedulingType === SchedulingType.COLLECTIVE &&
      "hidden" in eventType &&
      eventType.hidden &&
      eventType.length === internalServiceCollective.lengthMinutes &&
      !eventType.seatsPerTimeSlot &&
      !eventType.assignAllTeamMembers &&
      !eventType.beforeEventBuffer &&
      !eventType.afterEventBuffer &&
      !eventType.metadata?.nexusProcessing &&
      eventType.hosts.length === internalServiceCollective.hostIds.length &&
      eventType.hosts.every(
        (host) => host.isFixed && !host.groupId && internalServiceCollective.hostIds.includes(host.user.id)
      );
    if (!allowed) throw new HttpError({ statusCode: 404, message: "event_type_not_found" });
  }

  const isOrgTeamEvent = !!eventType?.team && !!eventType?.team?.parentId;

  return {
    ...eventType,
    bookingFields: getBookingFieldsWithSystemFields({ ...eventType, isOrgTeamEvent }),
  };
};

export const getEventType = withReporting(_getEventType, "getEventType");
