import { EventTypeRepository } from "@calcom/features/eventtypes/repositories/eventTypeRepository";
import { hasFilter } from "@calcom/features/filters/lib/hasFilter";
import { checkRateLimitAndThrowError } from "@calcom/lib/checkRateLimitAndThrowError";
import logger from "@calcom/lib/logger";
import type { PrismaClient } from "@calcom/prisma";
import { prisma } from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";
import type { TrpcSessionUser } from "../../../types";
import type { TGetEventTypesFromGroupSchema } from "./getByViewer.schema";
import { mapEventType } from "./util";
import { personalCalendarGroupWhere } from "@calcom/features/eventtypes/lib/personalCalendarGroups";
import { getPersonalCalendarGroups } from "./personalCalendarGroups.handler";

const log = logger.getSubLogger({ prefix: ["getEventTypesFromGroup"] });

type GetByViewerOptions = {
  ctx: {
    user: NonNullable<TrpcSessionUser>;
    prisma: PrismaClient;
  };
  input: TGetEventTypesFromGroupSchema;
};

type EventType = Awaited<ReturnType<EventTypeRepository["findAllByUpId"]>>[number];
type MappedEventType = Awaited<ReturnType<typeof mapEventType>>;
type MappedEventTypeWithHostFlag = MappedEventType & { isCurrentUserHost: boolean };

export const getEventTypesFromGroup = async ({
  ctx,
  input,
}: GetByViewerOptions): Promise<{
  eventTypes: MappedEventTypeWithHostFlag[];
  nextCursor: number | null | undefined;
}> => {
  await checkRateLimitAndThrowError({
    identifier: `eventTypes:getEventTypesFromGroup:${ctx.user.id}`,
    rateLimitingType: "common",
  });

  const userProfile = ctx.user.profile;
  const { group, limit, cursor, filters, searchQuery } = input;
  const { teamId, parentId } = group;

  const isFilterSet = (filters && hasFilter(filters)) || !!teamId;
  const isUpIdInFilter = filters?.upIds?.includes(userProfile.upId);

  const shouldListUserEvents =
    !isFilterSet || isUpIdInFilter || (isFilterSet && filters?.upIds && !isUpIdInFilter);

  const eventTypes: EventType[] = [];
  const eventTypeRepo = new EventTypeRepository(ctx.prisma);
  const term = searchQuery?.trim();
  const groupFilter = input.personalCalendarGroup;
  const conditions: Prisma.EventTypeWhereInput[] = [];
  const matchingIds: number[] = [];
  if ((groupFilter && groupFilter !== "all") || (term && input.searchGroupNames)) {
    const state = await getPersonalCalendarGroups(ctx, teamId ?? undefined);
    conditions.push(personalCalendarGroupWhere(state, groupFilter));
    if (term && input.searchGroupNames) {
      const groups = new Set(state.groups
        .filter(({ name }) => name.toLowerCase().includes(term.toLowerCase()))
        .map(({ id }) => id));
      for (const [id, groupId] of Object.entries(state.assignments)) {
        if (groups.has(groupId)) matchingIds.push(Number(id));
      }
    }
  }
  // OR at the root would replace the profile ownership constraint in findAllByUpId.
  if (term) conditions.push({
    OR: [{ title: { contains: term, mode: "insensitive" } }, { id: { in: matchingIds } }],
  });
  const status = input.calendarStatus;
  const path = ["nexusBookingPaused"];
  if (status === "paused") conditions.push({ metadata: { path, equals: true } });
  else if (status) conditions.push({
    hidden: status === "hidden",
    OR: [
      { metadata: { equals: Prisma.AnyNull } },
      { metadata: { path, equals: Prisma.AnyNull } },
      { metadata: { path, equals: false } },
    ],
  });
  const category = input.calendarCategory;
  if (category === "personal") {
    conditions.push({
      OR: [
        { metadata: { equals: Prisma.AnyNull } },
        { metadata: { path: ["nexusHostless"], equals: Prisma.AnyNull } },
        { metadata: { path: ["nexusHostless"], equals: false } },
      ],
    });
  }
  if (category === "hostless") conditions.push({ metadata: { path: ["nexusHostless"], equals: true } });
  else if (category === "class") conditions.push({ seatsPerTimeSlot: { gt: 0 } });
  else if (category) conditions.push({
    seatsPerTimeSlot: null,
    schedulingType: category === "personal" ? null : category === "ROUND_ROBIN" ? "ROUND_ROBIN" : category === "COLLECTIVE" ? "COLLECTIVE" : "MANAGED",
  });

  if (shouldListUserEvents || !teamId) {
    const personal = await eventTypeRepo.findAllByUpId(
      { upId: userProfile.upId, userId: ctx.user.id },
      {
        where: {
          teamId: null,
          schedulingType: null,
          AND: [...conditions, { OR: [{ parentId: null }, { userId: ctx.user.id }] }],
        },
        orderBy: [{ position: "desc" }, { id: "desc" }],
        limit,
        cursor,
      }
    );
    eventTypes.push(...personal);
  }

  if (teamId) {
    const teamEventTypes =
      (await eventTypeRepo.findTeamEventTypes({
        teamId,
        parentId,
        userId: ctx.user.id,
        limit,
        cursor,
        where: {
          AND: conditions,
          ...(isFilterSet && !!filters?.schedulingTypes
            ? {
                schedulingType: { in: filters.schedulingTypes },
              }
            : null),
        },
        orderBy: [
          {
            position: "desc",
          },
          {
            id: "desc",
          },
        ],
      })) ?? [];

    eventTypes.push(...teamEventTypes);
  }

  let nextCursor: number | null | undefined;
  if (eventTypes.length > limit) {
    const [nextItem] = eventTypes.splice(limit);
    nextCursor = nextItem?.id;
  }

  const mappedEventTypes: MappedEventType[] = await Promise.all(eventTypes.map(mapEventType));

  const eventTypeIds = mappedEventTypes.map((et) => et.id);
  const userHostEntries = await prisma.host.findMany({
    where: {
      userId: ctx.user.id,
      eventTypeId: { in: eventTypeIds },
    },
    select: {
      eventTypeId: true,
    },
  });
  const eventTypeIdsWhereUserIsHost = new Set(userHostEntries.map((h) => h.eventTypeId));

  const eventTypesWithHostFlag = mappedEventTypes.map((eventType) => ({
    ...eventType,
    isCurrentUserHost: eventTypeIdsWhereUserIsHost.has(eventType.id),
  }));

  const membership = await prisma.membership.findFirst({
    where: {
      userId: ctx.user.id,
      teamId: teamId ?? 0,
      accepted: true,
      role: "MEMBER",
    },
    select: {
      team: {
        select: {
          isPrivate: true,
        },
      },
    },
  });

  if (membership && membership.team.isPrivate)
    eventTypesWithHostFlag.forEach((evType) => {
      evType.users = [];
      evType.hosts = [];
      evType.children = [];
    });

  return { eventTypes: eventTypesWithHostFlag, nextCursor: nextCursor ?? undefined };
};
