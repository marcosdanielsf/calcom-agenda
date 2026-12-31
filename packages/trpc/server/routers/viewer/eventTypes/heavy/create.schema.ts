import { z } from "zod";

import { createEventTypeInput } from "@calcom/features/eventtypes/lib/schemas";
import { MAX_SEATS_PER_TIME_SLOT } from "@calcom/lib/constants";

// A turma nasce com um único anfitrião. Não ampliar o contrato dos demais consumidores do formulário.
export const ZCreateInputSchema = createEventTypeInput.and(
  z.object({ seatsPerTimeSlot: z.number().int().min(2).max(MAX_SEATS_PER_TIME_SLOT).optional() })
).refine(
  (value) => value.seatsPerTimeSlot === undefined ||
    (value.teamId == null && value.schedulingType == null && !value.metadata?.multipleDuration?.length),
  { path: ["seatsPerTimeSlot"], message: "Class bookings require one host and a single duration" }
);

export type TCreateInputSchema = z.infer<typeof ZCreateInputSchema>;
