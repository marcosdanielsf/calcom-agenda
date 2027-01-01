import process from "node:process";

/** Trava temporária da repetição escolhida na criação (equipe e agenda-ia). Só servidor. */
export const isGridSeriesRepeatEnabled = () => process.env.NEXUS_BOOKING_RECURRENCE_ENABLED === "1";
