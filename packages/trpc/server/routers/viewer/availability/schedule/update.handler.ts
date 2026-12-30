import { updateSchedule } from "@calcom/features/schedules/services/ScheduleService";
import { HttpError } from "@calcom/lib/http-error";
import { prisma } from "@calcom/prisma";
import type { TrpcSessionUser } from "@calcom/trpc/server/types";
import { TRPCError } from "@trpc/server";

import type { TUpdateInputSchema } from "./update.schema";

type User = NonNullable<TrpcSessionUser>;
type UpdateOptions = {
  ctx: {
    user: { id: User["id"]; defaultScheduleId: User["defaultScheduleId"]; timeZone: User["timeZone"] };
  };
  input: TUpdateInputSchema;
};

export const updateHandler = async ({ input, ctx }: UpdateOptions) => {
  const { user } = ctx;
  try {
    return await updateSchedule({ input, user, prisma });
  } catch (error) {
    if (error instanceof HttpError) {
      const code =
        error.statusCode === 409
          ? "CONFLICT"
          : error.statusCode === 400
            ? "BAD_REQUEST"
            : error.statusCode === 403
              ? "FORBIDDEN"
              : "UNAUTHORIZED";
      throw new TRPCError({ code, message: error.message });
    }
    throw error;
  }
};
