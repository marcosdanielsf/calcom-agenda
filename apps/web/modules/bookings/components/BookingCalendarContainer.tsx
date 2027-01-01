"use client";

import dayjs from "@calcom/dayjs";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { getTimeFormatStringFromUserTimeFormat } from "@calcom/lib/timeFormat";
import { trpc } from "@calcom/trpc/react";
import useMeQuery from "@calcom/trpc/react/hooks/useMeQuery";
import { Alert } from "@calcom/ui/components/alert";
import { Button } from "@calcom/ui/components/button";
import { ButtonGroup } from "@calcom/ui/components/buttonGroup";
import { ToggleGroup } from "@calcom/ui/components/form";
import { showToast } from "@calcom/ui/components/toast";
import { ChevronLeftIcon, ChevronRightIcon } from "@coss/ui/icons";
import { getCoreRowModel, getSortedRowModel, useReactTable } from "@tanstack/react-table";
import React, { useEffect, useMemo, useState } from "react";
import { useBookingCalendarData } from "~/bookings/hooks/useBookingCalendarData";
import { useBookingFilterOptions } from "~/bookings/hooks/useBookingFilterOptions";
import { useBookingFilters } from "~/bookings/hooks/useBookingFilters";
import { useCalendarAllowedFilters } from "~/bookings/hooks/useCalendarAllowedFilters";
import { useCalendarAutoSelector } from "~/bookings/hooks/useCalendarAutoSelector";
import { useCalendarRange } from "~/bookings/hooks/useCalendarRange";
import { useFacetedUniqueValues } from "~/bookings/hooks/useFacetedUniqueValues";
import { DataTableFilters } from "~/data-table/components/filters";
import { type BookingContact, useNexusShell } from "~/shell/NexusShell";
import { buildFilterColumns, getFilterColumnVisibility } from "../columns/filterColumns";
import {
  CALENDAR_RANGES,
  type CalendarRange,
  formatRangeLabel,
  getFetchEndDate,
  getZonedRangeWindow,
  shiftAnchor,
} from "../lib/calendarRange";
import { defaultBookingStart } from "../lib/newBooking";
import { BookingDetailsSheetStoreProvider } from "../store/bookingDetailsSheetStore";
import type { BookingListingStatus, BookingsGetOutput, RowData } from "../types";
import { BookingCalendarFilters } from "./BookingCalendarFilters";
import { BookingCalendarView } from "./BookingCalendarView";
import { BookingDetailsSheet } from "./BookingDetailsSheet";
import { BookingMonthView } from "./BookingMonthView";
import { NewBookingSheet } from "./NewBookingSheet";
import { NexusCalendarToolbar } from "./NexusCalendarToolbar";
import { type Block, TimeBlockEditor, usePersonalTimeBlocks } from "./PersonalTimeBlocks";
import { ViewToggleButton } from "./ViewToggleButton";
import { WeekPicker } from "./WeekPicker";

const STATUSES: BookingListingStatus[] = ["upcoming", "unconfirmed", "recurring", "past"];
const MONTH_STATUSES: BookingListingStatus[] = [...STATUSES, "cancelled"];

interface BookingCalendarContainerProps {
  status: BookingListingStatus;
  permissions: {
    canReadOthersBookings: boolean;
  };
  bookingsV3Enabled: boolean;
}

type CalendarRangeState = ReturnType<typeof useCalendarRange>;

interface BookingCalendarInnerProps extends BookingCalendarContainerProps {
  calendarRange: CalendarRangeState;
  visibleWindow: CalendarRangeState["window"];
  data?: {
    bookings: BookingsGetOutput["bookings"];
    recurringInfo: BookingsGetOutput["recurringInfo"];
    totalCount: BookingsGetOutput["totalCount"];
  };
  allowedFilterIds: string[];
  isPending: boolean;
  hasError: boolean;
  errorMessage?: string;
  hasNextPage: boolean;
  isFetched: boolean;
  isFetchingNextPage: boolean;
  timezone: string;
}

function BookingCalendarInner({
  status,
  permissions,
  bookingsV3Enabled,
  calendarRange,
  visibleWindow,
  data,
  allowedFilterIds,
  hasError,
  errorMessage,
  hasNextPage,
  isFetched,
  isFetchingNextPage,
  timezone,
}: BookingCalendarInnerProps) {
  const { t, i18n } = useLocale();
  const user = useMeQuery().data;
  const nexus = useNexusShell();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const { range, setRange, anchor, setAnchor, window: rangeWindow, userWeekStart } = calendarRange;
  const [newBookingStart, setNewBookingStart] = useState<Date | null>(null);
  const [contact, setContact] = useState<BookingContact | undefined>();
  const { kind, setKind, includesPersonal, userIds, eventTypeIds, teamIds } = useBookingFilters();
  const [editing, setEditing] = useState<{ owner: number; value: Date | Block } | null>(null);
  const blockQuery = usePersonalTimeBlocks(
    nexus ? user?.id : undefined,
    visibleWindow.start.toISOString(),
    visibleWindow.end.add(1, "millisecond").toISOString()
  );
  const personal = includesPersonal(user?.id);
  const blocks = personal && kind !== "appointments" ? (blockQuery.data?.blocks ?? []) : [];
  const openBlock = (value: Date | Block) => {
    if (user && blockQuery.data) setEditing({ owner: user.id, value });
  };

  const rowData = useBookingCalendarData({ data, status });

  // Extract bookings from table data
  const bookings = useMemo(() => {
    return rowData
      .filter((row): row is Extract<RowData, { type: "data" }> => row.type === "data")
      .map((row) => row.booking);
  }, [rowData]);

  // Handle auto-selection for calendar view
  useCalendarAutoSelector(bookings, hasNextPage, isFetched, isFetchingNextPage);

  const goToPrevious = () => setAnchor(shiftAnchor(range, anchor, -1));
  const goToNext = () => setAnchor(shiftAnchor(range, anchor, 1));
  const goToToday = () => setAnchor(null);

  const previousLabel = {
    day: t("agenda_view_previous_day"),
    week: t("view_previous_week"),
    month: t("view_previous_month"),
  }[range];
  const nextLabel = {
    day: t("agenda_view_next_day"),
    week: t("view_next_week"),
    month: t("view_next_month"),
  }[range];
  const rangeLabels: Record<CalendarRange, string> = {
    day: t("agenda_range_day"),
    week: t("agenda_range_week"),
    month: t("agenda_range_month"),
  };
  const periodLabel = formatRangeLabel(range, rangeWindow, anchor, i18n.language);

  const ErrorView = (
    <Alert
      severity="error"
      title={t("something_went_wrong")}
      message={errorMessage ?? t("error_loading_data")}
    />
  );

  const columns = useMemo(() => {
    return buildFilterColumns({ t, permissions, status }).filter((column) =>
      allowedFilterIds.includes(column.id || "")
    );
  }, [allowedFilterIds, t, permissions, status]);

  const { members, membersTruncated } = useBookingFilterOptions({
    canReadOthersBookings: permissions.canReadOthersBookings,
  });

  const getFacetedUniqueValues = useFacetedUniqueValues({
    canReadOthersBookings: permissions.canReadOthersBookings,
  });

  // Na visão de dia, com mais de uma pessoa, a grade ganha uma coluna por anfitrião.
  const dayPeople = useMemo(() => {
    if (!nexus || !user || range !== "day") return undefined;
    const names = new Map<number, string | null>((members ?? []).map((member) => [member.id, member.name]));
    names.set(user.id, user.name);
    const ids = new Set<number>(userIds ?? []);
    // Várias pessoas, ou filtro por calendário ou grupo: quem é responsável por algo no dia também
    // ganha coluna (no coletivo, a pessoa filtrada pode ser só participante).
    if (ids.size > 1 || (!ids.size && (eventTypeIds?.length || teamIds?.length))) {
      for (const booking of bookings) {
        if (!dayjs(booking.startTime).tz(timezone).isSame(visibleWindow.start, "day")) continue;
        if (booking.user) {
          ids.add(booking.user.id);
          names.set(booking.user.id, booking.user.name);
        }
      }
    }
    if (ids.size < 2) return undefined;
    return Array.from(ids, (id) => ({
      id,
      name:
        names.get(id) ||
        bookings.find((booking) => booking.user?.id === id)?.user?.name ||
        t("agenda_member_unnamed"),
    }));
  }, [nexus, user, range, members, userIds, eventTypeIds, teamIds, bookings, timezone, visibleWindow, t]);

  const table = useReactTable<RowData>({
    data: rowData,
    columns,
    initialState: {
      columnVisibility: getFilterColumnVisibility(),
    },
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getFacetedUniqueValues,
  });

  return (
    <>
      {membersTruncated && (
        <p className="mb-2 text-subtle text-xs" data-testid="booking-filter-members-truncated">
          {t("agenda_filter_members_truncated")}
        </p>
      )}
      {nexus ? (
        <NexusCalendarToolbar
          calendarRange={calendarRange}
          previousLabel={previousLabel}
          nextLabel={nextLabel}
          periodLabel={periodLabel}
          onPrevious={goToPrevious}
          onNext={goToNext}
          onToday={goToToday}
          filtersOpen={filtersOpen}
          toggleFilters={() => setFiltersOpen(!filtersOpen)}
          bookingsV3Enabled={bookingsV3Enabled}
          createBooking={(chosen) => {
            setContact(chosen);
            setNewBookingStart(defaultBookingStart({ anchor, now: new Date(), timeZone: timezone }));
          }}
          createBlock={
            blockQuery.data?.canCreate
              ? () => openBlock(defaultBookingStart({ anchor, now: new Date(), timeZone: timezone }))
              : undefined
          }
        />
      ) : (
        <div
          data-testid="booking-calendar-toolbar"
          className="-mx-1 mb-4 flex items-center gap-2 overflow-x-auto px-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          <div className="flex shrink-0 items-center gap-2">
            <WeekPicker anchor={anchor} label={periodLabel} onDateChange={setAnchor} />
            {allowedFilterIds.length > 0 && <DataTableFilters.FilterBar table={table} />}
          </div>

          <div className="flex shrink-0 items-center gap-2 md:ml-auto">
            <div
              data-testid="booking-range-toggle"
              className="[&_button]:min-h-10 [&_button]:min-w-10"
              aria-label={t("agenda_range_label")}>
              <ToggleGroup
                value={range}
                onValueChange={(value: CalendarRange) => {
                  if (value) setRange(value);
                }}
                options={CALENDAR_RANGES.map((value) => ({
                  value,
                  label: rangeLabels[value],
                  dataTestId: `booking-range-${value}`,
                }))}
              />
            </div>
            <Button color="secondary" onClick={goToToday} className="min-h-10 capitalize">
              {t("today")}
            </Button>
            <Button
              color="primary"
              StartIcon="plus"
              className="min-h-10"
              data-testid="new-booking-button"
              onClick={() =>
                setNewBookingStart(defaultBookingStart({ anchor, now: new Date(), timeZone: timezone }))
              }>
              {t("agenda_new_booking")}
            </Button>
            <ButtonGroup combined>
              <Button color="secondary" onClick={goToPrevious} className="min-h-10 min-w-10">
                <span className="sr-only">{previousLabel}</span>
                <ChevronLeftIcon className="h-4 w-4" />
              </Button>
              <Button color="secondary" onClick={goToNext} className="min-h-10 min-w-10">
                <span className="sr-only">{nextLabel}</span>
                <ChevronRightIcon className="h-4 w-4" />
              </Button>
            </ButtonGroup>
          </div>
          {/* No celular a barra rola: Lista/Calendário vem primeiro para não ficar escondido no fim */}
          <div className="order-first shrink-0 md:order-none">
            <ViewToggleButton bookingsV3Enabled={bookingsV3Enabled} />
          </div>
        </div>
      )}
      {blockQuery.isError && (
        <button className="text-sm text-red-600" type="button" onClick={() => void blockQuery.refetch()}>
          {t("agenda_block_load")} · {t("retry")}
        </button>
      )}
      <div
        className={
          nexus && filtersOpen
            ? "grid min-h-0 min-w-0 flex-1 grid-cols-1 md:grid-cols-[minmax(0,1fr)_20rem]"
            : "contents"
        }>
        <div className={nexus && filtersOpen ? "flex min-w-0 flex-1 flex-col" : "contents"}>
          {hasError ? (
            ErrorView
          ) : !isFetched ||
            hasNextPage ||
            isFetchingNextPage ||
            (kind === "blocks" && personal && blockQuery.isPending) ? (
            <p role="status" className="p-4 text-sm text-subtle">
              {t("loading")}
            </p>
          ) : range === "month" ? (
            <BookingMonthView
              bookings={bookings}
              timezone={timezone}
              kind={kind}
              blocks={blocks}
              showPersonal={!nexus || personal}
              anchor={anchor}
              weekStart={userWeekStart}
              onDayClick={(day) => {
                setRange("week");
                setAnchor(day);
              }}
            />
          ) : (
            <BookingCalendarView
              bookings={bookings}
              timezone={timezone}
              timeFormat={getTimeFormatStringFromUserTimeFormat(user?.timeFormat)}
              kind={kind}
              blocks={blocks}
              showPersonal={!nexus || personal}
              onBlockClick={openBlock}
              people={dayPeople}
              personalOwnerId={user?.id}
              rangeStart={visibleWindow.start}
              dayCount={range === "day" ? 1 : 7}
              onEmptyCellClick={
                kind === "blocks"
                  ? blockQuery.data?.canCreate && personal
                    ? openBlock
                    : undefined
                  : setNewBookingStart
              }
            />
          )}
        </div>
        {nexus && filtersOpen && (
          <div className="order-first min-h-0 min-w-0 md:order-last">
            <BookingCalendarFilters
              kind={kind}
              setKind={setKind}
              currentUser={user}
              canReadOthersBookings={permissions.canReadOthersBookings}
              onClose={() => setFiltersOpen(false)}
            />
          </div>
        )}
      </div>
      <NewBookingSheet
        start={newBookingStart}
        contact={contact}
        onClose={() => {
          setNewBookingStart(null);
          setContact(undefined);
        }}
      />
      {editing && user?.id === editing.owner && (
        <TimeBlockEditor
          owner={editing.owner}
          initial={editing.value}
          timezone={timezone}
          close={() => setEditing(null)}
          onSaved={() => {
            if (!personal || kind === "appointments") showToast(t("agenda_block_hidden"), "warning");
          }}
        />
      )}

      <BookingDetailsSheet
        userTimeZone={user?.timeZone}
        userTimeFormat={user?.timeFormat === null ? undefined : user?.timeFormat}
        userId={user?.id}
        userEmail={user?.email}
      />
    </>
  );
}

export function BookingCalendarContainer(props: BookingCalendarContainerProps) {
  const nexus = useNexusShell();
  const { canReadOthersBookings } = props.permissions;
  const account = useMeQuery().data;
  const { userIds, eventTypeIds, teamIds, kind, isService, isRental } = useBookingFilters();
  const blocksOnly = nexus && kind === "blocks";
  const calendarRange = useCalendarRange();
  const timezone = account?.timeZone || "UTC";
  const visibleWindow = useMemo(
    () => getZonedRangeWindow(calendarRange.window, timezone),
    [calendarRange.window.start, calendarRange.window.end, timezone]
  );
  const { start: windowStart, end: windowEnd } = visibleWindow;

  const allowedFilterIds = useCalendarAllowedFilters({
    canReadOthersBookings,
  });

  const query = trpc.viewer.bookings.get.useInfiniteQuery(
    {
      limit: 100, // Use max limit for calendar view
      filters: {
        statuses: nexus && calendarRange.range === "month" ? MONTH_STATUSES : STATUSES,
        nexusResponsibleOnly: nexus || undefined,
        nexusService: nexus ? isService : undefined,
        nexusRental: nexus ? isRental : undefined,
        userIds: nexus || canReadOthersBookings ? userIds : undefined,
        eventTypeIds,
        teamIds: nexus || allowedFilterIds.includes("teamId") ? teamIds : undefined,
        // Only the visible window (day, week or month grid) is fetched
        afterStartDate: windowStart.toISOString(),
        beforeEndDate: getFetchEndDate(windowEnd),
      },
    },
    {
      getNextPageParam: (lastPage) => lastPage.nextCursor,
      staleTime: 5 * 60 * 1000, // 5 minutes - data is considered fresh
      gcTime: 30 * 60 * 1000, // 30 minutes - cache retention time
      enabled: !!account && !blocksOnly,
    }
  );

  const { isFetched, hasNextPage, isFetchingNextPage, fetchNextPage } = query;

  // Automatically fetch all pages until no more data
  useEffect(() => {
    if (!blocksOnly && hasNextPage && !isFetchingNextPage && !query.isError) {
      fetchNextPage();
    }
  }, [blocksOnly, hasNextPage, isFetchingNextPage, fetchNextPage, query.isError]);

  // Flatten all pages into a single data object
  const data = useMemo(() => {
    if (blocksOnly || !query.data?.pages) return undefined;

    // Combine all bookings from all pages
    const allBookings = query.data.pages.flatMap((page) => page.bookings);

    // recurringInfo is the same across all pages (queried globally by user, not per page)
    const recurringInfo = query.data.pages[0]?.recurringInfo ?? [];

    // totalCount is the same across all pages
    const totalCount = query.data.pages[0]?.totalCount ?? 0;

    return { bookings: allBookings, recurringInfo, totalCount };
  }, [blocksOnly, query.data?.pages]);

  const bookings = useMemo(() => data?.bookings ?? [], [data?.bookings]);

  return (
    <BookingDetailsSheetStoreProvider bookings={bookings}>
      <BookingCalendarInner
        {...props}
        calendarRange={calendarRange}
        visibleWindow={visibleWindow}
        timezone={timezone}
        data={data}
        allowedFilterIds={allowedFilterIds}
        isPending={!blocksOnly && query.isPending}
        hasError={!blocksOnly && !!query.error}
        errorMessage={query.error?.message}
        hasNextPage={!blocksOnly && hasNextPage}
        isFetched={blocksOnly || isFetched}
        isFetchingNextPage={!blocksOnly && isFetchingNextPage}
      />
    </BookingDetailsSheetStoreProvider>
  );
}
