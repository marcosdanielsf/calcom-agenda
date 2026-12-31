import {
  ColumnFilterType,
  ZDateRangeFilterValue,
  ZMultiSelectFilterValue,
  ZTextFilterValue,
} from "@calcom/features/data-table";
import { useDataTable } from "~/data-table/hooks/useDataTable";
import { useFilterValue } from "~/data-table/hooks/useFilterValue";
import type { CalendarKind } from "../components/PersonalTimeBlocks";

export function useBookingFilters() {
  const { updateFilter, removeFilter } = useDataTable();
  const category = useFilterValue("agendaCategory", ZMultiSelectFilterValue)?.data[0];
  const isService = category === "services";
  function setService(value: boolean) {
    if (!value) removeFilter("agendaCategory");
    else updateFilter("agendaCategory", { type: ColumnFilterType.MULTI_SELECT, data: ["services"] });
  }
  const selected = useFilterValue("agendaKind", ZMultiSelectFilterValue)?.data[0];
  const kind: CalendarKind = selected === "appointments" || selected === "blocks" ? selected : "all";
  function setKind(value: CalendarKind) {
    if (value === "all") removeFilter("agendaKind");
    else updateFilter("agendaKind", { type: ColumnFilterType.MULTI_SELECT, data: [value] });
  }
  const eventTypeIds = useFilterValue("eventTypeId", ZMultiSelectFilterValue)?.data as number[] | undefined;
  const teamIds = useFilterValue("teamId", ZMultiSelectFilterValue)?.data as number[] | undefined;
  const userIds = useFilterValue("userId", ZMultiSelectFilterValue)?.data as number[] | undefined;
  const dateRange = useFilterValue("dateRange", ZDateRangeFilterValue)?.data;
  const attendeeName = useFilterValue("attendeeName", ZTextFilterValue);
  const attendeeEmail = useFilterValue("attendeeEmail", ZTextFilterValue);
  const bookingUid = useFilterValue("bookingUid", ZTextFilterValue)?.data?.operand as string | undefined;

  return {
    isService,
    setService,
    kind,
    setKind,
    includesPersonal: (owner?: number) =>
      !!owner && (!userIds?.length || userIds.includes(owner)) && !eventTypeIds?.length && !teamIds?.length,
    eventTypeIds,
    teamIds,
    userIds,
    dateRange,
    attendeeName,
    attendeeEmail,
    bookingUid,
  };
}
