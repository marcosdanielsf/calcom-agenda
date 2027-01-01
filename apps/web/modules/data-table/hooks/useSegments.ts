import { recalculateDateRange } from "@calcom/features/data-table/lib/dateRange";
import {
  type SegmentIdentifier,
  SYSTEM_SEGMENT_PREFIX,
  type UseSegments,
} from "@calcom/features/data-table/lib/types";
import { isDateRangeFilterValue } from "@calcom/features/data-table/lib/utils";
import { trpc } from "@calcom/trpc/react";
import { useMemo } from "react";

export const segmentTableIdentifier = (value: string) => (value.startsWith("/bookings") ? "bookings" : value);

export const useSegments: UseSegments = ({ tableIdentifier, providedSegments, systemSegments }) => {
  const key = segmentTableIdentifier(tableIdentifier);
  const isBookings = key === "bookings";
  const utils = trpc.useUtils();
  const query = trpc.viewer.filterSegments.list.useQuery(
    { tableIdentifier: key },
    { enabled: isBookings && !providedSegments }
  );
  const preference = trpc.viewer.filterSegments.setPreference.useMutation({
    onSuccess: () => void utils.viewer.filterSegments.list.invalidate({ tableIdentifier: key }),
  });
  const rawSegments = providedSegments
    ? { segments: providedSegments, preferredSegmentId: null as SegmentIdentifier | null }
    : query.data;
  const isSuccess = Boolean(providedSegments) || !isBookings || query.isSuccess;
  const setPreference = (args: { tableIdentifier: string; segmentId: SegmentIdentifier | null }) => {
    if (isBookings) preference.mutate({ ...args, tableIdentifier: key });
  };

  const preferredSegmentId = useMemo(() => rawSegments?.preferredSegmentId || null, [rawSegments]);

  const segments = useMemo(() => {
    const userSegments = (providedSegments || rawSegments?.segments || []).filter(
      (segment) => !isBookings || segment.scope === "USER"
    );

    const processedSystemSegments = (systemSegments || []).map((segment) => ({
      perPage: 10,
      tableIdentifier,
      ...segment,
      id: `${SYSTEM_SEGMENT_PREFIX}${segment.id}`,
      type: "system" as const,
      activeFilters: segment.activeFilters.map((filter) => {
        if (isDateRangeFilterValue(filter.v)) {
          return {
            ...filter,
            v: recalculateDateRange(filter.v),
          };
        }
        return filter;
      }),
    }));

    const processedUserSegments = userSegments.map((segment) => ({
      ...segment,
      type: "user" as const,
      activeFilters: segment.activeFilters.map((filter) => {
        if (isDateRangeFilterValue(filter.v)) {
          return {
            ...filter,
            v: recalculateDateRange(filter.v),
          };
        }
        return filter;
      }),
    }));

    return [...processedSystemSegments, ...processedUserSegments];
  }, [rawSegments, providedSegments, systemSegments, tableIdentifier, isBookings]);

  return {
    segments,
    preferredSegmentId,
    isSuccess,
    setPreference,
    isSegmentEnabled: true,
  };
};
