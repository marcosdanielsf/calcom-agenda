import { randomUUID } from "node:crypto";
import {
  changePersonalCalendarGroups,
  type PersonalCalendarGroups,
  type personalCalendarGroupAction,
  personalCalendarGroupsKey,
  readPersonalCalendarGroups,
} from "@calcom/features/eventtypes/lib/personalCalendarGroups";
import { PermissionCheckService } from "@calcom/features/membership/permissionCheckService";
import type { PrismaClient } from "@calcom/prisma";
import { Prisma } from "@calcom/prisma/client";
import { MembershipRole } from "@calcom/prisma/enums";
import { TRPCError } from "@trpc/server";
import type { z } from "zod";

type Context = { prisma: PrismaClient; user: { id: number } };

async function loadGroupOwner(ctx: Context, teamId?: number, writing = false) {
  if (teamId) {
    const membership = await ctx.prisma.membership.findFirst({
      where: { userId: ctx.user.id, teamId, accepted: true, role: { in: ["ADMIN", "OWNER"] } },
      select: { team: { select: { metadata: true } } },
    });
    if (!membership) throw new TRPCError({ code: "FORBIDDEN" });
    const allowed = await new PermissionCheckService().checkPermission({
      userId: ctx.user.id,
      teamId,
      permission: writing ? "eventType.update" : "eventType.read",
      fallbackRoles: [MembershipRole.ADMIN, MembershipRole.OWNER],
    });
    if (!allowed) throw new TRPCError({ code: "FORBIDDEN" });
    return membership.team;
  }
  return ctx.prisma.user.findUniqueOrThrow({
    where: { id: ctx.user.id },
    select: { metadata: true },
  });
}

export async function getPersonalCalendarGroups(
  ctx: Context,
  teamId?: number
): Promise<PersonalCalendarGroups> {
  const owner = await loadGroupOwner(ctx, teamId);
  return readPersonalCalendarGroups(owner.metadata);
}

export async function updatePersonalCalendarGroups(
  ctx: Context,
  input: z.infer<typeof personalCalendarGroupAction> & { teamId?: number }
) {
  const owner = await loadGroupOwner(ctx, input.teamId, true);
  if (input.action === "assign") {
    const event = await ctx.prisma.eventType.findFirst({
      where: {
        id: input.eventTypeId,
        ...(input.teamId
          ? { teamId: input.teamId }
          : { userId: ctx.user.id, teamId: null, schedulingType: null }),
        parentId: null,
      },
      select: { id: true },
    });
    if (!event) throw new TRPCError({ code: "NOT_FOUND" });
  }
  let next: PersonalCalendarGroups;
  try {
    next = changePersonalCalendarGroups(readPersonalCalendarGroups(owner.metadata), input, randomUUID());
  } catch {
    throw new TRPCError({ code: "BAD_REQUEST", message: "agenda_group_invalid" });
  }
  const metadata =
    owner.metadata && typeof owner.metadata === "object" && !Array.isArray(owner.metadata)
      ? owner.metadata
      : {};
  // Comparing the entire JSON preserves unrelated settings and rejects a stale concurrent write.
  const update = {
    where: { id: input.teamId ?? ctx.user.id, metadata: { equals: owner.metadata ?? Prisma.AnyNull } },
    data: { metadata: { ...metadata, [personalCalendarGroupsKey]: next } },
  };
  const updated = input.teamId
    ? await ctx.prisma.team.updateMany(update)
    : await ctx.prisma.user.updateMany(update);
  if (updated.count !== 1) throw new TRPCError({ code: "CONFLICT", message: "agenda_group_conflict" });
  return next;
}
