import { z } from "zod";

const occurrence = {
  uid: z.string().min(1).max(128),
  version: z.string().datetime().nullable(),
  scope: z.enum(["one", "following", "all"]),
};
export const changeByOwnerInput = z.discriminatedUnion("action", [
  z
    .object({
      ...occurrence,
      action: z.literal("edit"),
      title: z.string().trim().min(1).max(200).optional(),
      description: z
        .string()
        .trim()
        .max(4000)
        .regex(/^[^<>\u0000]*$/)
        .nullable()
        .optional(),
      // Note only the organizer sees. Never sent to the guest or to the external calendar.
      internalNote: z.string().trim().max(4000).nullable().optional(),
    })
    .strict(),
  z
    .object({
      ...occurrence,
      action: z.literal("remove"),
      cancel: z.boolean(),
      reason: z.string().trim().max(500).optional(),
    })
    .strict(),
]);
