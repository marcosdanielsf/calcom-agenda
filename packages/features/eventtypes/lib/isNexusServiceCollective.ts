export function isNexusServiceCollective(metadata: unknown): boolean {
  return (
    !!metadata &&
    typeof metadata === "object" &&
    (Object.prototype.hasOwnProperty.call(metadata, "nexusCollectiveServiceId") ||
      Object.prototype.hasOwnProperty.call(metadata, "nexusCollectivePageId"))
  );
}
