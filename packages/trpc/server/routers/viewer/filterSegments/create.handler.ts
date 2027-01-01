import { FilterSegmentRepository } from "@calcom/features/data-table/repositories/filterSegment";
import type { TCreateFilterSegmentInputSchema } from "@calcom/features/data-table/repositories/filterSegment.type";
import type { TrpcSessionUser } from "@calcom/trpc/server/types";
import { TRPCError } from "@trpc/server";
import { assertBookingTable } from "./bookingScope";

export const createFilterSegmentHandler = async ({
  ctx,
  input,
}: {
  ctx: {
    user: NonNullable<TrpcSessionUser>;
  };
  input: TCreateFilterSegmentInputSchema;
}) => {
  assertBookingTable(input.tableIdentifier);
  if (input.scope !== "USER") throw new TRPCError({ code: "BAD_REQUEST" });
  const repository = new FilterSegmentRepository();
  return await repository.create({
    userId: ctx.user.id,
    input,
  });
};
