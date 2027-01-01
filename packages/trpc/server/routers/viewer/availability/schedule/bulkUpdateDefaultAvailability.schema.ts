import { z } from "zod";

export const ZBulkUpdateToDefaultAvailabilityInputSchema = z.object({
  eventTypeIds: z.array(z.number()),
  selectedDefaultScheduleId: z.number().int().positive().nullable().optional(),
  previousScheduleId: z.number().int().positive().nullable().optional(),
  useAccountDefault: z.boolean().optional(),
});

export type TBulkUpdateToDefaultAvailabilityInputSchema = z.infer<
  typeof ZBulkUpdateToDefaultAvailabilityInputSchema
>;
