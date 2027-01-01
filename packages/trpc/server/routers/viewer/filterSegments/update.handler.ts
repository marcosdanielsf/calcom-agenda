import { FilterSegmentRepository } from "@calcom/features/data-table/repositories/filterSegment";
import type { TUpdateFilterSegmentInputSchema } from "@calcom/features/data-table/repositories/filterSegment.type";
import type { TrpcSessionUser } from "@calcom/trpc/server/types";
import { TRPCError } from "@trpc/server";
import { assertBookingTable, assertOwnBookingSegment } from "./bookingScope";

export const updateFilterSegmentHandler = async ({
  ctx,
  input,
}: {
  ctx: {
    user: NonNullable<TrpcSessionUser>;
  };
  input: TUpdateFilterSegmentInputSchema;
}) => {
  if (input.scope !== "USER") throw new TRPCError({ code: "BAD_REQUEST" });
  if (input.tableIdentifier !== undefined) assertBookingTable(input.tableIdentifier);
  await assertOwnBookingSegment(input.id, ctx.user.id);
  const repository = new FilterSegmentRepository();
  return await repository.update({
    userId: ctx.user.id,
    input,
  });
};
