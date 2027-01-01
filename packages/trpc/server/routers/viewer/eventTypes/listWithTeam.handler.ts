import { gridServiceCollectivesFor } from "@calcom/features/bookings/lib/nexusServiceCollective";
import { allowsGridSeries, isGridSeriesRepeatEnabled } from "@calcom/lib/gridSeriesFlag";
import { parseRecurringEvent } from "@calcom/lib/isRecurringEvent";
import db from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";
import { MembershipRole, SchedulingType } from "@calcom/prisma/enums";
import type { TrpcSessionUser } from "../../../types";

type ListWithTeamOptions = {
  ctx: {
    user: Pick<NonNullable<TrpcSessionUser>, "id">;
  };
};

/** Uma escolha só cabe no rodízio com um anfitrião por reserva. */
export async function gridRoundRobinsFor(userId: number, eventTypeId?: number) {
  const calendars = await db.eventType.findMany({
    where: {
      ...(eventTypeId === undefined ? {} : { id: eventTypeId }),
      schedulingType: SchedulingType.ROUND_ROBIN,
      seatsPerTimeSlot: null,
      assignAllTeamMembers: false,
      assignRRMembersUsingSegment: false,
      team: {
        members: {
          some: { userId, accepted: true, role: { in: [MembershipRole.OWNER, MembershipRole.ADMIN] } },
        },
      },
      hosts: { some: {}, none: { OR: [{ isFixed: true }, { groupId: { not: null } }] } },
    },
    select: {
      id: true,
      teamId: true,
      hosts: {
        select: {
          user: { select: { id: true, name: true, username: true, email: true, timeZone: true } },
          member: { select: { teamId: true, userId: true, accepted: true } },
        },
        orderBy: { userId: "asc" },
      },
    },
  });
  return calendars.map(({ id, teamId, hosts }) => ({
    id,
    teamId,
    hosts: hosts
      .filter(({ user, member }) => member?.accepted && member.teamId === teamId && member.userId === user.id)
      .map(({ user }) => user),
  }));
}

export const listWithTeamHandler = async ({ ctx }: ListWithTeamOptions) => {
  const userId = ctx.user.id;
  const query = Prisma.sql`SELECT "public"."EventType"."id", "public"."EventType"."teamId", "public"."EventType"."title", "public"."EventType"."slug", "public"."EventType"."length", "public"."EventType"."recurringEvent", "j1"."name" as "teamName", "u"."username" as "username",
      COALESCE("public"."EventType"."metadata"->>'nexusBookingPaused' = 'true', false) AS "bookingPaused",
      "public"."EventType"."metadata", "public"."EventType"."price", "public"."EventType"."seatsPerTimeSlot", "public"."EventType"."locations"->0->>'type' AS "firstLocation",
      "public"."EventType"."bookingLimits", "public"."EventType"."durationLimits", "public"."EventType"."maxActiveBookingsPerBooker", "public"."EventType"."requiresConfirmation", "public"."EventType"."requiresConfirmationForFreeEmail", "j1"."bookingLimits" AS "teamBookingLimits"
    FROM "public"."EventType"
    LEFT JOIN "public"."Team" AS "j1" ON ("j1"."id") = ("public"."EventType"."teamId")
    LEFT JOIN "public"."users" AS "u" ON ("u"."id") = ("public"."EventType"."userId")
    WHERE "public"."EventType"."userId" = ${userId}
    UNION
    SELECT "public"."EventType"."id", "public"."EventType"."teamId", "public"."EventType"."title", "public"."EventType"."slug", "public"."EventType"."length", "public"."EventType"."recurringEvent", "j1"."name" as "teamName", "u"."username" as "username",
      COALESCE("public"."EventType"."metadata"->>'nexusBookingPaused' = 'true', false) AS "bookingPaused",
      "public"."EventType"."metadata", "public"."EventType"."price", "public"."EventType"."seatsPerTimeSlot", "public"."EventType"."locations"->0->>'type' AS "firstLocation",
      "public"."EventType"."bookingLimits", "public"."EventType"."durationLimits", "public"."EventType"."maxActiveBookingsPerBooker", "public"."EventType"."requiresConfirmation", "public"."EventType"."requiresConfirmationForFreeEmail", "j1"."bookingLimits" AS "teamBookingLimits"
    FROM "public"."EventType"
    INNER JOIN "public"."Team" AS "j1" ON ("j1"."id") = ("public"."EventType"."teamId")
    INNER JOIN "public"."Membership" AS "t2" ON "t2"."teamId" = "j1"."id"
    LEFT JOIN "public"."users" AS "u" ON ("u"."id") = ("public"."EventType"."userId")
    WHERE "t2"."userId" = ${userId} AND "t2"."accepted" = true`;

  const [result, gridCalendars, gridCollectives] = await Promise.all([
    db.$queryRaw<
      {
        id: number;
        teamId: number | null;
        title: string;
        slug: string;
        length: number;
        recurringEvent: Prisma.JsonValue;
        bookingPaused: boolean;
        metadata: Prisma.JsonValue;
        price: number;
        seatsPerTimeSlot: number | null;
        firstLocation: string | null;
        bookingLimits: Prisma.JsonValue;
        durationLimits: Prisma.JsonValue;
        teamBookingLimits: Prisma.JsonValue;
        maxActiveBookingsPerBooker: number | null;
        requiresConfirmation: boolean;
        requiresConfirmationForFreeEmail: boolean;
        teamName: string | null;
        username: string | null;
      }[]
    >(query),
    gridRoundRobinsFor(userId),
    gridServiceCollectivesFor(userId),
  ]);
  const gridHostsByCalendar = new Map(gridCalendars.map(({ id, hosts }) => [id, hosts]));
  const gridCollectiveIds = new Set(gridCollectives.map(({ eventTypeId }) => eventTypeId));

  return result.map((row) => ({
    id: row.id,
    team: row.teamId ? { id: row.teamId, name: row.teamName || "" } : null,
    title: row.title,
    slug: row.slug,
    length: row.length,
    bookingPaused: row.bookingPaused,
    recurringEvent: gridCollectiveIds.has(row.id) ? null : parseRecurringEvent(row.recurringEvent),
    gridCollective: gridCollectiveIds.has(row.id),
    // Mesma regra que o servidor aplica ao criar a série.
    seriesAllowed: allowsGridSeries(row),
    repeatEnabled: isGridSeriesRepeatEnabled(),
    firstLocation: row.firstLocation,
    username: row.teamId ? null : row.username,
    gridHosts: (gridHostsByCalendar.get(row.id) ?? [])
      .map(({ id, name, username, timeZone }) => ({ id, label: name || username || "", timeZone }))
      .filter(({ label }) => label),
  }));
};
