import { FilterSegmentRepository } from "@calcom/features/data-table/repositories/filterSegment";
import type { TListFilterSegmentsInputSchema } from "@calcom/features/data-table/repositories/filterSegment.type";
import type { TrpcSessionUser } from "@calcom/trpc/server/types";
import { assertBookingTable } from "./bookingScope";

export const listHandler = async ({
  ctx,
  input,
}: {
  ctx: {
    user: NonNullable<TrpcSessionUser>;
  };
  input: TListFilterSegmentsInputSchema;
}) => {
  assertBookingTable(input.tableIdentifier);
  const repository = new FilterSegmentRepository();
  const result = await repository.get({
    userId: ctx.user.id,
    tableIdentifier: input.tableIdentifier,
  });
  const segments = result.segments.filter(
    (segment) => segment.scope === "USER" && segment.userId === ctx.user.id
  );
  const preferredSegmentId =
    result.preferredSegmentId?.type === "user" &&
    !segments.some((segment) => segment.id === result.preferredSegmentId?.id)
      ? null
      : result.preferredSegmentId;
  return { segments, preferredSegmentId };
};
