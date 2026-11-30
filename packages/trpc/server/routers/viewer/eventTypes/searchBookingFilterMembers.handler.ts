import { PermissionCheckService } from "@calcom/features/membership/permissionCheckService";
import type { PrismaClient } from "@calcom/prisma/client";
import { MembershipRole } from "@calcom/prisma/enums";

import type { TrpcSessionUser } from "../../../types";

const BOOKING_FILTER_MEMBERS_LIMIT = 500;

type Options = { ctx: { user: NonNullable<TrpcSessionUser>; prisma: PrismaClient } };

/**
 * Pessoas que o filtro de reservas oferece: membros das equipes em que quem pergunta é admin ou dono.
 * Devolve só id e nome (ou email na falta do nome), até o teto, e avisa quando passou dele.
 */
export const searchBookingFilterMembersHandler = async ({ ctx }: Options) => {
  const teamIds = await new PermissionCheckService().getTeamIdsWithPermission({
    userId: ctx.user.id,
    permission: "booking.read",
    fallbackRoles: [MembershipRole.ADMIN, MembershipRole.OWNER],
  });
  if (teamIds.length === 0) return { members: [], truncated: false };

  const memberships = await ctx.prisma.membership.findMany({
    where: { teamId: { in: teamIds }, accepted: true },
    distinct: ["userId"],
    orderBy: { userId: "asc" },
    take: BOOKING_FILTER_MEMBERS_LIMIT + 1,
    select: { user: { select: { id: true, name: true, email: true } } },
  });

  return {
    members: memberships
      .slice(0, BOOKING_FILTER_MEMBERS_LIMIT)
      .map(({ user }) => ({ id: user.id, name: user.name ?? user.email })),
    truncated: memberships.length > BOOKING_FILTER_MEMBERS_LIMIT,
  };
};
