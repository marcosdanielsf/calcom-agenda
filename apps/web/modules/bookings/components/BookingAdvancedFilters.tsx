"use client";

import { ColumnFilterType } from "@calcom/features/data-table";
import type { ActiveFilters, FilterValue, TextFilterOperator } from "@calcom/features/data-table/lib/types";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import useMeQuery from "@calcom/trpc/react/hooks/useMeQuery";
import { Button } from "@calcom/ui/components/button";
import { ListFilterIcon, XIcon } from "@coss/ui/icons";
import { useEffect, useRef, useState } from "react";
import { useBookingFilterOptions } from "~/bookings/hooks/useBookingFilterOptions";
import { useEventTypes } from "~/bookings/hooks/useEventTypes";
import { useDataTableSegment, useDataTableState } from "~/data-table/contexts";

const ids = [
  "attendeeName",
  "attendeeEmail",
  "bookingUid",
  "dateRange",
  "eventTypeId",
  "userId",
  "teamId",
] as const;
type Field = (typeof ids)[number];
type Row = {
  field: Field;
  value: string;
  end: string;
  operator: TextFilterOperator;
  values: number[];
  original?: FilterValue;
};

function rowsFromFilters(filters: ActiveFilters): Row[] {
  return filters.flatMap(({ f, v }) => {
    if (!ids.includes(f as Field) || !v) return [];
    const base: Row = {
      field: f as Field,
      value: "",
      end: "",
      operator: "contains",
      values: [],
      original: v,
    };
    if (v.type === ColumnFilterType.TEXT)
      return [{ ...base, value: v.data.operand, operator: v.data.operator }];
    if (v.type === ColumnFilterType.DATE_RANGE)
      return [
        { ...base, value: v.data.startDate?.slice(0, 10) ?? "", end: v.data.endDate?.slice(0, 10) ?? "" },
      ];
    if (v.type === ColumnFilterType.MULTI_SELECT)
      return [{ ...base, values: v.data.filter((id): id is number => typeof id === "number") }];
    return [];
  });
}

export function BookingAdvancedFilters({
  onClose,
  canReadOthersBookings,
}: {
  onClose: () => void;
  canReadOthersBookings: boolean;
}) {
  const { t } = useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const { activeFilters, setActiveFilters, setPageIndex } = useDataTableState();
  const { clearSystemSegmentSelectionIfExists } = useDataTableSegment();
  const [rows, setRows] = useState(() => rowsFromFilters(activeFilters));
  const user = useMeQuery().data;
  const { members, teams, membersTruncated } = useBookingFilterOptions({ canReadOthersBookings });
  const events = useEventTypes();
  const options = {
    eventTypeId: events.flatMap((e) =>
      typeof e.value === "number" ? [{ value: e.value, label: e.label }] : []
    ),
    teamId: (teams ?? []).map((team) => ({ value: team.id, label: team.name })),
    userId: [
      ...(user ? [{ value: user.id, label: user.name || t("agenda_member_unnamed") }] : []),
      ...(members ?? [])
        .filter((member) => member.id !== user?.id)
        .map((member) => ({ value: member.id, label: member.name || t("agenda_member_unnamed") })),
    ],
  };
  const labels: Record<Field, string> = {
    attendeeName: t("attendee_name"),
    attendeeEmail: t("attendee_email_variable"),
    bookingUid: t("booking_uid"),
    dateRange: t("date_range"),
    eventTypeId: t("event_type"),
    userId: t("member"),
    teamId: t("team"),
  };
  const update = (index: number, change: Partial<Row>) =>
    setRows((previous) =>
      previous.map((row, i) => (i === index ? { ...row, ...change, original: undefined } : row))
    );
  const invalid = rows.some((row) =>
    row.original
      ? false
      : row.field === "dateRange"
        ? (!row.value && !row.end) || (!!row.value && !!row.end && row.value > row.end)
        : row.field in options
          ? !row.values.length
          : !row.value.trim()
  );
  const apply = () => {
    const next: ActiveFilters = rows.map((row) => {
      if (row.original) return { f: row.field, v: row.original };
      if (row.field === "dateRange")
        return {
          f: row.field,
          v: {
            type: ColumnFilterType.DATE_RANGE,
            data: { startDate: row.value || null, endDate: row.end || null, preset: "custom" },
          },
        };
      if (row.field in options)
        return { f: row.field, v: { type: ColumnFilterType.MULTI_SELECT, data: row.values } };
      return {
        f: row.field,
        v: {
          type: ColumnFilterType.TEXT,
          data: { operator: row.field === "bookingUid" ? "equals" : row.operator, operand: row.value.trim() },
        },
      };
    });
    void setActiveFilters((previous) => [
      ...(previous ?? []).filter(({ f }) => !ids.includes(f as Field)),
      ...next,
    ]);
    setPageIndex(0);
    clearSystemSegmentSelectionIfExists();
    onClose();
  };
  return (
    <dialog
      ref={dialog}
      aria-label={t("agenda_advanced_filters")}
      onCancel={onClose}
      className="fixed inset-0 m-0 h-full max-h-none w-full max-w-none bg-transparent p-0 backdrop:bg-black/30"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}>
      <section className="nexus-filter-drawer bg-default ml-auto flex h-full w-full max-w-[500px] flex-col shadow-xl">
        <header className="border-subtle flex items-center justify-between border-b p-5">
          <ListFilterIcon className="size-10 rounded-full bg-blue-50 p-2 text-blue-600" />
          <div className="flex-1">
            <h2 className="text-emphasis text-lg font-semibold">{t("agenda_advanced_filters")}</h2>
            <p className="text-subtle text-sm">{t("agenda_filter_description")}</p>
          </div>
          <button type="button" aria-label={t("close")} onClick={onClose}>
            <XIcon className="size-5" />
          </button>
        </header>
        <div className="flex-1 space-y-3 overflow-y-auto p-5">
          {rows.map((row, index) => (
            <div key={row.field} className="border-subtle bg-subtle space-y-2 rounded-lg border p-3">
              {index > 0 && <div className="text-subtle text-sm">{t("agenda_filter_and")}</div>}
              <div className="flex gap-2">
                <select
                  aria-label={t("agenda_filter_field")}
                  className="border-default bg-default min-w-0 flex-1 rounded-md border p-2"
                  value={row.field}
                  onChange={(event) =>
                    update(index, {
                      field: event.target.value as Field,
                      value: "",
                      end: "",
                      values: [],
                      operator: "contains",
                    })
                  }>
                  {ids
                    .filter((id) => id === row.field || !rows.some((item) => item.field === id))
                    .map((id) => (
                      <option key={id} value={id}>
                        {labels[id]}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  aria-label={t("agenda_filter_remove")}
                  onClick={() => setRows((previous) => previous.filter((_, i) => i !== index))}>
                  ✕
                </button>
              </div>
              {row.field === "userId" && membersTruncated && (
                <p role="status" className="text-subtle text-sm">
                  {t("agenda_filter_members_truncated")}
                </p>
              )}
              {row.field === "dateRange" ? (
                <div className="flex gap-2">
                  <input
                    aria-label={t("agenda_filter_from")}
                    type="date"
                    className="border-default bg-default min-w-0 flex-1 rounded-md border p-2"
                    value={row.value}
                    onChange={(event) => update(index, { value: event.target.value })}
                  />
                  <input
                    aria-label={t("agenda_filter_to")}
                    type="date"
                    className="border-default bg-default min-w-0 flex-1 rounded-md border p-2"
                    value={row.end}
                    onChange={(event) => update(index, { end: event.target.value })}
                  />
                </div>
              ) : row.field in options ? (
                <select
                  multiple
                  aria-label={labels[row.field]}
                  className="border-default bg-default w-full rounded-md border p-2"
                  value={row.values.map(String)}
                  onChange={(event) =>
                    update(index, {
                      values: Array.from(event.target.selectedOptions, (option) => Number(option.value)),
                    })
                  }>
                  {options[row.field as keyof typeof options].map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="flex gap-2">
                  {row.field !== "bookingUid" && (
                    <select
                      aria-label={t("agenda_filter_operator")}
                      className="border-default bg-default rounded-md border p-2"
                      value={row.operator}
                      onChange={(event) =>
                        update(index, { operator: event.target.value as TextFilterOperator })
                      }>
                      <option value="contains">{t("agenda_filter_contains")}</option>
                      <option value="equals">{t("agenda_filter_equals")}</option>
                      {!["contains", "equals"].includes(row.operator) && (
                        <option value={row.operator}>{row.operator}</option>
                      )}
                    </select>
                  )}
                  <input
                    aria-label={labels[row.field]}
                    className="border-default bg-default min-w-0 flex-1 rounded-md border p-2"
                    value={row.value}
                    onChange={(event) => update(index, { value: event.target.value })}
                  />
                </div>
              )}
            </div>
          ))}
          <Button
            color="secondary"
            StartIcon="plus"
            disabled={rows.length === ids.length}
            onClick={() => {
              const field = ids.find((id) => !rows.some((row) => row.field === id));
              if (field)
                setRows((previous) => [
                  ...previous,
                  { field, value: "", end: "", operator: "contains", values: [] },
                ]);
            }}>
            {t("add_filter")}
          </Button>
          <Button color="minimal" onClick={() => setRows([])}>
            {t("agenda_clear_all")}
          </Button>
        </div>
        <footer className="border-subtle flex justify-end gap-2 border-t p-4">
          <Button color="secondary" onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button color="primary" disabled={invalid} onClick={apply}>
            {t("apply")}
          </Button>
        </footer>
      </section>
    </dialog>
  );
}
