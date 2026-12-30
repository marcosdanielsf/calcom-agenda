"use client";

import { useLocale } from "@calcom/lib/hooks/useLocale";
import { EmptyScreen } from "@calcom/ui/components/empty-screen";
import SkeletonLoader from "@components/booking/SkeletonLoader";
import type { Table as ReactTable } from "@tanstack/react-table";
import { DataTableWrapper } from "~/data-table/components";
import { useDataTable } from "~/data-table/hooks/useDataTable";
import { useNexusShell } from "~/shell/NexusShell";
import type { BookingListingStatus, RowData } from "../types";

const descriptionByStatus: Record<BookingListingStatus, string> = {
  upcoming: "upcoming_bookings",
  recurring: "recurring_bookings",
  past: "past_bookings",
  cancelled: "cancelled_bookings",
  unconfirmed: "unconfirmed_bookings",
};

type BookingListViewProps = {
  status: BookingListingStatus;
  table: ReactTable<RowData>;
  isPending: boolean;
  totalRowCount?: number;
  ErrorView?: React.ReactNode;
  hasError?: boolean;
};

export function BookingList({
  status,
  table,
  isPending,
  totalRowCount,
  ErrorView,
  hasError,
}: BookingListViewProps) {
  const { t } = useLocale();
  const nexus = useNexusShell();
  const { columnVisibility, setColumnVisibility } = useDataTable();
  const fields = ["time", "attendees", "status", "calendar", "organizer"] as const;

  return (
    <>
      {nexus && (
        <details className="mb-2 text-sm text-default" data-testid="booking-columns">
          <summary className="w-fit cursor-pointer rounded-md border border-default px-3 py-2">
            {t("agenda_columns")}
          </summary>
          <div className="flex flex-wrap gap-x-4 gap-y-2 py-3">
            {fields.map((key) => (
              <label key={key} className="flex cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  data-testid={`booking-column-${key}`}
                  checked={columnVisibility[key] !== false}
                  onChange={(event) => {
                    const visible = event.currentTarget.checked;
                    setColumnVisibility((current) => ({ ...current, [key]: visible }));
                  }}
                />
                {t(key)}
              </label>
            ))}
          </div>
        </details>
      )}
      <DataTableWrapper
        className="mb-6"
        table={table}
        testId={`${status}-bookings`}
        bodyTestId="bookings"
        headerClassName="hidden"
        isPending={isPending}
        totalRowCount={totalRowCount}
        variant="compact"
        paginationMode="standard"
        separatorClassName="py-4 pl-6 text-xs font-medium leading-4"
        LoaderView={<SkeletonLoader />}
        EmptyView={
          <div className="flex items-center justify-center pt-2 xl:pt-0">
            <EmptyScreen
              Icon="calendar"
              headline={t("no_status_bookings_yet", { status: t(status).toLowerCase() })}
              description={t("no_status_bookings_yet_description", {
                status: t(status).toLowerCase(),
                description: t(descriptionByStatus[status]),
              })}
            />
          </div>
        }
        ErrorView={ErrorView}
        hasError={hasError}
      />
    </>
  );
}
