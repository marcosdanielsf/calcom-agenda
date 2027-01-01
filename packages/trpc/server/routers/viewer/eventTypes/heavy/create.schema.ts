import { z } from "zod";

import { createEventTypeInput } from "@calcom/features/eventtypes/lib/schemas";
import { MAX_SEATS_PER_TIME_SLOT } from "@calcom/lib/constants";

// A turma nasce com um único anfitrião. Não ampliar o contrato dos demais consumidores do formulário.
export const ZCreateInputSchema = createEventTypeInput.and(
  z.object({ hostless: z.literal(true).optional(), seatsPerTimeSlot: z.number().int().min(2).max(MAX_SEATS_PER_TIME_SLOT).optional() })
).refine(
  (value) => !value.hostless || (value.teamId == null && !value.schedulingType &&
    !value.seatsPerTimeSlot && !value.scheduleId && !value.locations?.length && !value.calVideoSettings),
  { path: ["hostless"], message: "agenda_hostless_hint" }
).refine(
  (value) => value.seatsPerTimeSlot === undefined ||
    (value.teamId == null && value.schedulingType == null && !value.metadata?.multipleDuration?.length),
  { path: ["seatsPerTimeSlot"], message: "Class bookings require one host and a single duration" }
);

export type TCreateInputSchema = z.infer<typeof ZCreateInputSchema>;
