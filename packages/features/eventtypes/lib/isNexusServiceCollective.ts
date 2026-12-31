export function isNexusServiceCollective(metadata: unknown): boolean {
  return (
    !!metadata &&
    typeof metadata === "object" &&
    (Object.prototype.hasOwnProperty.call(metadata, "nexusCollectiveServiceId") ||
      Object.prototype.hasOwnProperty.call(metadata, "nexusCollectivePageId"))
  );
}

export function isUnavailableForPublicSlots(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== "object") return false;
  return (
    isNexusServiceCollective(metadata) ||
    ("nexusHostless" in metadata && metadata.nexusHostless === true) ||
    ("nexusBookingPaused" in metadata && metadata.nexusBookingPaused === true)
  );
}
