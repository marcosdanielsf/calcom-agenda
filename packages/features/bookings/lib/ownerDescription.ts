// Booking.description guarda as observações de quem reservou. Nunca preenchê-las no editor do anfitrião.
export function ownerDescription(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== "object" || !("nexusPublicDescription" in metadata)) return;
  const value = metadata.nexusPublicDescription;
  if (typeof value === "string" && value.length <= 4000 && !/[<>\u0000]/.test(value)) return value;
}
