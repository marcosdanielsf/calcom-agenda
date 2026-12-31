import { isNexusServiceCollective } from "@calcom/features/eventtypes/lib/isNexusServiceCollective";
import { MembershipRole } from "@calcom/prisma/enums";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import authedProcedure from "../../../../procedures/authedProcedure";
import { router } from "../../../../trpc";
import { createEventPbacProcedure } from "../util";
import { ZCreateInputSchema } from "./create.schema";
import { ZDuplicateInputSchema } from "./duplicate.schema";
import { ZUpdateInputSchema } from "./update.schema";

export const eventTypesRouter = router({
  setBookingPause: createEventPbacProcedure("eventType.update", [MembershipRole.ADMIN, MembershipRole.OWNER])
    .input(z.object({ eventTypeId: z.number().int().positive(), paused: z.boolean() }).strict())
    .mutation(async ({ ctx, input }) => {
      const type = await ctx.prisma.eventType.findUniqueOrThrow({
        where: { id: input.eventTypeId },
        select: {
          userId: true,
          teamId: true,
          parentId: true,
          schedulingType: true,
          metadata: true,
          updatedAt: true,
        },
      });
      if (
        (!type.teamId && type.userId !== ctx.user.id) ||
        type.parentId ||
        type.schedulingType === "MANAGED" ||
        isNexusServiceCollective(type.metadata)
      )
        throw new TRPCError({ code: "FORBIDDEN" });
      const metadata = type.metadata ?? {};
      if (typeof metadata !== "object" || Array.isArray(metadata))
        throw new TRPCError({ code: "PRECONDITION_FAILED" });
      if (metadata.nexusHostless === true && !input.paused)
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "agenda_hostless_hint" });
      if ((metadata.nexusBookingPaused === true) === input.paused) return { paused: input.paused };
      const result = await ctx.prisma.eventType.updateMany({
        where: { id: input.eventTypeId, userId: type.userId, teamId: type.teamId, updatedAt: type.updatedAt },
        data: { metadata: { ...metadata, nexusBookingPaused: input.paused } },
      });
      if (result.count !== 1) throw new TRPCError({ code: "CONFLICT" });
      return { paused: input.paused };
    }),
  create: authedProcedure.input(ZCreateInputSchema).mutation(async ({ ctx, input }) => {
    const { createHandler } = await import("./create.handler");

    return createHandler({
      ctx,
      input,
    });
  }),
  duplicate: createEventPbacProcedure("eventType.create", [MembershipRole.ADMIN, MembershipRole.OWNER])
    .input(ZDuplicateInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { duplicateHandler } = await import("./duplicate.handler");

      return duplicateHandler({
        ctx,
        input,
      });
    }),
  update: createEventPbacProcedure("eventType.update", [MembershipRole.ADMIN, MembershipRole.OWNER])
    .input(ZUpdateInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { updateHandler } = await import("./update.handler");

      return updateHandler({
        ctx,
        input,
      });
    }),
});
