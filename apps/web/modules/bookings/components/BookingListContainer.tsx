"use client";

import dayjs from "@calcom/dayjs";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { trpc } from "@calcom/trpc/react";
import useMeQuery from "@calcom/trpc/react/hooks/useMeQuery";
import { Alert } from "@calcom/ui/components/alert";
import { Badge } from "@calcom/ui/components/badge";
import { Button } from "@calcom/ui/components/button";
import { ToggleGroup } from "@calcom/ui/components/form";
import { WipeMyCalActionButton } from "@calcom/web/components/apps/wipemycalother/wipeMyCalActionButton";
import { getCoreRowModel, useReactTable } from "@tanstack/react-table";
import { useRouter } from "next/navigation";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useBookingFilters } from "~/bookings/hooks/useBookingFilters";
import { useBookingListColumns } from "~/bookings/hooks/useBookingListColumns";
import { useBookingListData } from "~/bookings/hooks/useBookingListData";
import { useBookingStatusTab } from "~/bookings/hooks/useBookingStatusTab";
import { useCalendarRange } from "~/bookings/hooks/useCalendarRange";
import { useFacetedUniqueValues } from "~/bookings/hooks/useFacetedUniqueValues";
import { useListAutoSelector } from "~/bookings/hooks/useListAutoSelector";
import { DataTableFilters, DataTableSegment } from "~/data-table/components";
import { useDataTable } from "~/data-table/hooks/useDataTable";
import { useDisplayedFilterCount } from "~/data-table/hooks/useDisplayedFilterCount";
import { useNexusAppointment, useNexusShell } from "~/shell/NexusShell";
import { getZonedRangeWindow } from "../lib/calendarRange";
import { nextSlotFrom } from "../lib/newBooking";
import { validStatuses } from "../lib/validStatuses";
import {
  BookingDetailsSheetStoreProvider,
  useBookingDetailsSheetStore,
} from "../store/bookingDetailsSheetStore";
import type { BookingListingStatus, BookingsGetOutput, RowData } from "../types";
import { BookingAdvancedFilters } from "./BookingAdvancedFilters";
import { BookingCalendarFilters } from "./BookingCalendarFilters";
import { BookingDetailsSheet } from "./BookingDetailsSheet";
import { BookingList } from "./BookingList";
import { NewBookingSheet } from "./NewBookingSheet";
import { NexusCategoryPicker } from "./NexusCalendarToolbar";
import { usePersonalTimeBlocks } from "./PersonalTimeBlocks";
import { ViewToggleButton } from "./ViewToggleButton";

function PersonalBlocksList({
  owner,
  timezone,
  descending,
}: {
  owner?: number;
  timezone: string;
  descending: boolean;
}) {
  const { t } = useLocale();
  const { searchTerm, clearAll, setSearchTerm } = useDataTable();
  const { includesPersonal, dateRange, attendeeName, attendeeEmail, bookingUid, kind } = useBookingFilters();
  const range = useCalendarRange();
  const window = getZonedRangeWindow(range.window, timezone);
  const start = dateRange?.startDate
    ? dayjs(dateRange.startDate).tz(timezone, true).startOf("day")
    : window.start;
  const end = dateRange?.endDate ? dayjs(dateRange.endDate).tz(timezone, true).endOf("day") : window.end;
  const personal = includesPersonal(owner) && !attendeeName && !attendeeEmail && !bookingUid;
  const query = usePersonalTimeBlocks(
    personal ? owner : undefined,
    start.toISOString(),
    end.add(1, "millisecond").toISOString()
  );
  if (personal && query.isError)
    return (
      <Button color="secondary" onClick={() => void query.refetch()}>
        {t("agenda_block_load")} · {t("retry")}
      </Button>
    );
  if (personal && query.isPending)
    return <div aria-busy className="bg-muted h-16 animate-pulse rounded-lg" />;
  const title = searchTerm?.trim().toLocaleLowerCase() ?? "";
  const blocks = personal
    ? (query.data?.blocks ?? []).filter((block) => block.title.toLocaleLowerCase().includes(title))
    : [];
  if (kind === "all" && !blocks.length) return null;
  blocks.sort((a, b) => (descending ? -1 : 1) * a.start.localeCompare(b.start));
  return (
    <section data-testid="booking-list-blocks">
      <h2 className="text-emphasis font-medium">
        {t("agenda_blocks")} ({blocks.length})
      </h2>
      <p className="text-subtle text-sm">
        {start.format("DD/MM/YYYY")} – {end.format("DD/MM/YYYY")}
      </p>
      {!blocks.length && (
        <div className="flex items-center gap-3 py-4">
          <p role="status">{t("no_results")}</p>
          <Button
            color="secondary"
            onClick={() => {
              setSearchTerm(null);
              clearAll();
            }}>
            {t("agenda_clear_all")}
          </Button>
        </div>
      )}
      {blocks.map((block) => (
        <div
          key={block.id}
          className="border-subtle flex flex-wrap justify-between gap-2 border-b py-3 text-sm">
          <span className="break-words">{block.title}</span>
          <span>
            {dayjs(block.start).tz(timezone).format("DD/MM/YYYY HH:mm")} –{" "}
            {dayjs(block.end).tz(timezone).format("DD/MM/YYYY HH:mm")}
          </span>
        </div>
      ))}
    </section>
  );
}

interface FilterButtonProps {
  table: ReturnType<typeof useReactTable<RowData>>;
  displayedFilterCount: number;
  setShowFilters: (value: boolean | ((prev: boolean) => boolean)) => void;
}

function FilterButton({ table, displayedFilterCount, setShowFilters }: FilterButtonProps) {
  const { t } = useLocale();

  if (displayedFilterCount === 0) {
    return <DataTableFilters.AddFilterButton table={table} />;
  }

  return (
    <Button
      color="secondary"
      StartIcon="list-filter"
      className="h-full"
      size="sm"
      onClick={() => setShowFilters((value) => !value)}>
      {t("filter")}
      <Badge variant="gray" className="ml-1">
        {displayedFilterCount}
      </Badge>
    </Button>
  );
}

interface BookingListContainerProps {
  status: BookingListingStatus;
  permissions: {
    canReadOthersBookings: boolean;
  };
  bookingsV3Enabled: boolean;
  bookingAuditEnabled: boolean;
}

interface BookingListInnerProps extends BookingListContainerProps {
  data?: BookingsGetOutput;
  isPending: boolean;
  hasError: boolean;
  errorMessage?: string;
  totalRowCount?: number;
  bookings: BookingsGetOutput["bookings"];
  search: string;
  setSearch: (value: string) => void;
  applySearch: (value: string) => void;
  sortStart: "asc" | "desc";
  setSortStart: (value: "asc" | "desc") => void;
}

function BookingListInner({
  status,
  permissions,
  bookings,
  bookingsV3Enabled,
  bookingAuditEnabled,
  data,
  isPending,
  hasError,
  errorMessage,
  totalRowCount,
  search,
  setSearch,
  applySearch,
  sortStart,
  setSortStart,
}: BookingListInnerProps) {
  const { t } = useLocale();
  const user = useMeQuery().data;
  const setSelectedBookingUid = useBookingDetailsSheetStore((state) => state.setSelectedBookingUid);
  const router = useRouter();
  const [showFilters, setShowFilters] = useState(true);
  const nexus = useNexusShell();
  const [panelOpen, setPanelOpen] = useState(false);
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState(false);
  const { kind, setKind, listTab, setListTab } = useBookingFilters();
  const { currentTab: routeTab, tabOptions } = useBookingStatusTab(nexus);
  const currentTab = nexus && listTab ? listTab : routeTab;
  const [newBookingStart, setNewBookingStart] = useState<Date | null>(null);
  const openAppointment = useNexusAppointment();

  // Handle auto-selection for list view
  useListAutoSelector(bookings);

  const ErrorView = (
    <Alert
      severity="error"
      title={t("something_went_wrong")}
      message={errorMessage ?? t("error_loading_data")}
    />
  );

  const handleBookingClick = useCallback(
    (bookingUid: string) => {
      setSelectedBookingUid(bookingUid);
    },
    [setSelectedBookingUid]
  );

  const columns = useBookingListColumns({
    user,
    status,
    canReadOthersBookings: permissions.canReadOthersBookings,
    bookingsV3Enabled,
    handleBookingClick,
  });

  const finalData = useBookingListData({
    data,
    status: currentTab === "all" ? "all" : status,
    descending: sortStart === "desc",
    userTimeZone: user?.timeZone,
  });

  const getFacetedUniqueValues = useFacetedUniqueValues({
    canReadOthersBookings: permissions.canReadOthersBookings,
  });

  const displayedFilterCount = useDisplayedFilterCount({
    columnIdsToHide: ["agendaKind", "agendaCategory", "agendaListTab"],
  });
  const { clearAll } = useDataTable();
  const clearSearch = () => {
    setSearch("");
    applySearch("");
  };

  useEffect(() => {
    if (displayedFilterCount === 0) {
      // reset to true, so it shows filters as soon as any filter is applied
      setShowFilters(true);
    }
  }, [displayedFilterCount]);

  const table = useReactTable<RowData>({
    data: finalData,
    columns,
    initialState: {
      columnVisibility: {
        eventTypeId: false,
        teamId: false,
        userId: false,
        attendeeName: false,
        attendeeEmail: false,
        dateRange: false,
        bookingUid: false,
      },
    },
    getCoreRowModel: getCoreRowModel(),
    manualSorting: true,
    getFacetedUniqueValues,
  });

  const isEmpty = !data?.bookings || data.bookings.length === 0;

  const newBooking = (
    <Button
      color="primary"
      StartIcon="plus"
      className="shrink-0"
      data-testid="new-booking-button"
      onClick={openAppointment ?? (() => setNewBookingStart(nextSlotFrom(new Date())))}>
      {t(nexus ? "agenda_list_new" : "agenda_new_booking")}
    </Button>
  );
  return (
    <>
      <div className={nexus ? "nexus-list-controls" : "flex flex-wrap items-center gap-2"}>
        {nexus && (
          <div className="nexus-list-heading">
            <h2>{t("agenda_list_title")}</h2>
            <NexusCategoryPicker />
            {newBooking}
          </div>
        )}
        {/* Desktop: full width on first row, Mobile: full width on first row with horizontal scroll */}
        <div className="w-full md:w-auto">
          <div data-testid="booking-status-tabs" className="overflow-x-auto md:overflow-visible">
            <ToggleGroup
              value={currentTab}
              onValueChange={(value) => {
                if (!value) return;
                const selectedTab = tabOptions.find((tab) => tab.value === value);
                if (nexus && selectedTab) {
                  setListTab(selectedTab.value);
                  return;
                }
                if (selectedTab?.href) {
                  router.push(selectedTab.href);
                }
              }}
              options={tabOptions}
            />
          </div>
        </div>

        {/* Filtros e alternador numa linha só: no celular ela rola em vez de quebrar */}
        <div
          data-testid="booking-list-toolbar"
          className="-mx-1 flex min-w-0 flex-1 items-center gap-2 overflow-x-auto px-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {nexus && (
            <Button
              color="secondary"
              data-testid="booking-list-manage"
              aria-expanded={panelOpen}
              aria-controls={panelOpen ? "calendar-filters" : undefined}
              onClick={() => setPanelOpen((open) => !open)}>
              {kind === "all"
                ? t("agenda_manage_view")
                : kind === "blocks"
                  ? t("agenda_blocks")
                  : t("agenda_appointments")}
            </Button>
          )}
          {nexus ? (
            <Button color="secondary" StartIcon="list-filter" onClick={() => setAdvancedFiltersOpen(true)}>
              {t("agenda_advanced_filters")}
              {displayedFilterCount > 0 && (
                <Badge variant="gray" className="ml-1">
                  {displayedFilterCount}
                </Badge>
              )}
            </Button>
          ) : (
            <FilterButton
              table={table}
              displayedFilterCount={displayedFilterCount}
              setShowFilters={setShowFilters}
            />
          )}

          <form
            role="search"
            className="border-default flex h-9 min-w-40 items-center gap-1 rounded-md border px-2"
            onSubmit={(event) => {
              event.preventDefault();
              applySearch(search.trim());
            }}>
            <input
              type="search"
              maxLength={100}
              aria-label={t("title")}
              placeholder={t(nexus ? "agenda_search_title" : "title")}
              className="min-w-0 flex-1 bg-transparent text-sm"
              value={search}
              onChange={(event) => {
                if (event.target.value === "") clearSearch();
                else setSearch(event.target.value);
              }}
            />
            <button type="submit" className="text-sm text-blue-600">
              {t("search")}
            </button>
          </form>
          <select
            aria-label={t("date")}
            className="border-default h-9 shrink-0 rounded-md border px-2 text-sm"
            value={sortStart}
            onChange={(event) => setSortStart(event.target.value === "desc" ? "desc" : "asc")}>
            <option value="asc">{t("date")} ↑</option>
            <option value="desc">{t("date")} ↓</option>
          </select>

          <div className="hidden grow md:block" />

          <DataTableSegment.Select placeholder={nexus ? t("agenda_smart_lists") : undefined} />
          <DataTableSegment.SaveButton />
          {!nexus && newBooking}
          {/* <BookingsCsvDownload status={status} /> */}
          {/* No celular a barra rola: Lista/Calendário vem primeiro para não ficar escondido no fim */}
          {bookingsV3Enabled && (
            <div className="order-first shrink-0 md:order-none">
              <ViewToggleButton bookingsV3Enabled={bookingsV3Enabled} />
            </div>
          )}
        </div>
      </div>
      {displayedFilterCount > 0 && showFilters && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <DataTableFilters.ActiveFilters table={table} />
          <DataTableFilters.AddFilterButton table={table} variant="minimal" />

          {/* Desktop: auto-pushed to right via flex-grow spacer */}
          <div className="hidden flex-grow md:block" />

          <Button
            color="minimal"
            data-testid="clear-filters-button"
            StartIcon="x"
            onClick={() => {
              clearSearch();
              clearAll();
            }}>
            {t("clear")}
          </Button>
        </div>
      )}
      {status === "upcoming" && currentTab !== "all" && !isEmpty && kind !== "blocks" && (
        <WipeMyCalActionButton className="mt-4" bookingStatus={status} bookingsEmpty={isEmpty} />
      )}
      <div
        className={
          nexus && panelOpen ? "mt-4 grid min-w-0 grid-cols-1 md:grid-cols-[minmax(0,1fr)_20rem]" : "mt-4"
        }>
        <div className={nexus && panelOpen ? "min-w-0 overflow-x-auto" : "contents"}>
          {nexus && kind !== "appointments" && (
            <PersonalBlocksList
              owner={user?.id}
              timezone={user?.timeZone || "UTC"}
              descending={sortStart === "desc"}
            />
          )}
          {(!nexus || kind !== "blocks") && (
            <BookingList
              status={status}
              showAll={currentTab === "all"}
              table={table}
              isPending={isPending}
              totalRowCount={totalRowCount}
              ErrorView={ErrorView}
              hasError={hasError}
            />
          )}
        </div>
        {nexus && panelOpen && (
          <div className="order-first min-w-0 self-start md:order-last">
            <BookingCalendarFilters
              kind={kind}
              setKind={setKind}
              currentUser={user}
              canReadOthersBookings={permissions.canReadOthersBookings}
              onClose={() => setPanelOpen(false)}
              onClear={clearSearch}
            />
          </div>
        )}
      </div>

      {bookingsV3Enabled && (
        <BookingDetailsSheet
          userTimeZone={user?.timeZone}
          userTimeFormat={user?.timeFormat === null ? undefined : user?.timeFormat}
          userId={user?.id}
          userEmail={user?.email}
          bookingAuditEnabled={bookingAuditEnabled}
        />
      )}
      <NewBookingSheet start={newBookingStart} onClose={() => setNewBookingStart(null)} />
      {nexus && advancedFiltersOpen && (
        <BookingAdvancedFilters
          canReadOthersBookings={permissions.canReadOthersBookings}
          onClose={() => setAdvancedFiltersOpen(false)}
        />
      )}
    </>
  );
}

export function BookingListContainer(props: BookingListContainerProps) {
  const nexus = useNexusShell();
  const account = useMeQuery().data;
  const timezone = account?.timeZone || "UTC";
  const { limit, offset, setPageIndex, isValidatorPending, searchTerm, setSearchTerm, sorting, setSorting } =
    useDataTable();
  const [search, setSearch] = useState(searchTerm);
  useEffect(() => setSearch(searchTerm), [searchTerm]);
  const savedStartSort = sorting.find((item) => item.id === "startTime");
  const {
    eventTypeIds,
    teamIds,
    userIds,
    dateRange,
    attendeeName,
    attendeeEmail,
    bookingUid,
    kind,
    isService,
    isRental,
    listTab,
  } = useBookingFilters();
  const selected = nexus && listTab ? listTab : props.status;
  const showAll = selected === "all";
  const status = selected === "all" ? "upcoming" : selected;
  let sortStart: "asc" | "desc" = status === "past" || status === "cancelled" ? "desc" : "asc";
  if (savedStartSort) sortStart = savedStartSort.desc ? "desc" : "asc";

  // Build query input once - shared between query and prefetching
  const queryInput = useMemo(
    () => ({
      limit,
      offset,
      filters: {
        statuses: showAll ? [...validStatuses] : [status],
        nexusResponsibleOnly: nexus || undefined,
        nexusService: nexus ? isService : undefined,
        nexusRental: nexus ? isRental : undefined,
        eventTypeIds,
        teamIds,
        userIds,
        attendeeName,
        bookingSearch: searchTerm || undefined,
        attendeeEmail,
        bookingUid,
        afterStartDate: dateRange?.startDate
          ? dayjs(dateRange.startDate).tz(timezone, true).startOf("day").toISOString()
          : undefined,
        beforeEndDate: dateRange?.endDate
          ? dayjs(dateRange.endDate).tz(timezone, true).endOf("day").toISOString()
          : undefined,
      },
      sort: { sortStart },
    }),
    [
      limit,
      offset,
      status,
      showAll,
      nexus,
      isService,
      isRental,
      eventTypeIds,
      teamIds,
      userIds,
      attendeeName,
      searchTerm,
      sortStart,
      attendeeEmail,
      bookingUid,
      dateRange,
      timezone,
    ]
  );

  const query = trpc.viewer.bookings.get.useQuery(queryInput, {
    staleTime: 5 * 60 * 1000, // 5 minutes - data is considered fresh
    gcTime: 30 * 60 * 1000, // 30 minutes - cache retention time
    enabled: !isValidatorPending && !!account && !(nexus && kind === "blocks"),
  });

  const bookings = useMemo(
    () => (nexus && kind === "blocks" ? [] : (query.data?.bookings ?? [])),
    [nexus, kind, query.data?.bookings]
  );

  // Always call the hook and provide navigation capabilities
  // The BookingDetailsSheet is only rendered when bookingsV3Enabled is true (see line 212)
  // const capabilities = useListNavigationCapabilities({
  //   limit,
  //   offset,
  //   totalCount: query.data?.totalCount,
  //   setPageIndex,
  //   queryInput,
  // });

  return (
    <BookingDetailsSheetStoreProvider bookings={bookings}>
      <BookingListInner
        {...props}
        status={status}
        data={query.data}
        isPending={query.isPending}
        hasError={!!query.error}
        errorMessage={query.error?.message}
        totalRowCount={query.data?.totalCount}
        bookings={bookings}
        search={search}
        setSearch={setSearch}
        applySearch={(value) => {
          setSearchTerm(value || null);
          setPageIndex(0);
        }}
        sortStart={sortStart}
        setSortStart={(value) => {
          setSorting([{ id: "startTime", desc: value === "desc" }]);
          setPageIndex(0);
        }}
      />
    </BookingDetailsSheetStoreProvider>
  );
}
