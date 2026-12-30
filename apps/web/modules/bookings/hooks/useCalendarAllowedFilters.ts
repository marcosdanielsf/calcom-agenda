import { useNexusShell } from "~/shell/NexusShell";

const groups = ["eventTypeId", "teamId"];
const peopleAndGroups = ["userId", ...groups];

export function useCalendarAllowedFilters({ canReadOthersBookings }: { canReadOthersBookings: boolean }) {
  // Personal accounts in Nexus can explicitly select themselves. Clearing must stay cleared.
  const nexus = useNexusShell();
  return nexus || canReadOthersBookings ? peopleAndGroups : groups;
}
