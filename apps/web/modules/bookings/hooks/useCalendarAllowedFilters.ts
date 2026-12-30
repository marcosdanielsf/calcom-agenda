import { useMemo, useEffect, useRef } from "react";

import { ColumnFilterType } from "@calcom/features/data-table";
import { useDataTable } from "~/data-table/hooks/useDataTable";
import useMeQuery from "@calcom/trpc/react/hooks/useMeQuery";
import { useBookingFilters } from "./useBookingFilters";

/**
 * Custom hook to manage allowed filters for calendar view
 * - Everyone: eventTypeId and teamId (grupo) filters
 * - Users with permission to read others' bookings: also userId, defaulting to their own ID
 */
export function useCalendarAllowedFilters({ canReadOthersBookings }: { canReadOthersBookings: boolean }) {
  const { data: user } = useMeQuery();
  const { userIds } = useBookingFilters();
  const { updateFilter, removeFilter } = useDataTable();
  const allowedFilterIds = useMemo(
    () => (canReadOthersBookings ? ["userId", "eventTypeId", "teamId"] : ["eventTypeId", "teamId"]),
    [canReadOthersBookings]
  );
  const hasInitialized = useRef(false);

  useEffect(() => {
    if (!user || hasInitialized.current) return;

    hasInitialized.current = true;

    if (!canReadOthersBookings && userIds?.length) removeFilter("userId");
    if (canReadOthersBookings && !userIds?.length) {
      updateFilter("userId", {
        type: ColumnFilterType.MULTI_SELECT,
        data: [user.id],
      });
    }
  }, [user, userIds, canReadOthersBookings, updateFilter, removeFilter]);

  return allowedFilterIds;
}
