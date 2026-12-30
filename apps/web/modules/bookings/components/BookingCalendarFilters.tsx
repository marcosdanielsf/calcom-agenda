"use client";

import { ColumnFilterType } from "@calcom/features/data-table";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { ChevronDownIcon, ChevronRightIcon, SearchIcon, XIcon } from "@coss/ui/icons";
import { useState } from "react";
import { useBookingFilterOptions } from "~/bookings/hooks/useBookingFilterOptions";
import { useBookingFilters } from "~/bookings/hooks/useBookingFilters";
import { useEventTypes } from "~/bookings/hooks/useEventTypes";
import { useDataTable } from "~/data-table/hooks/useDataTable";
import type { CalendarKind } from "./PersonalTimeBlocks";

type Option = { label: string; value: number };
type Section = { id: string; title: string; options: Option[]; selected: number[] };

function FilterSection({ section, query }: { section: Section; query: string }) {
  const { t } = useLocale();
  const { updateFilter, removeFilter } = useDataTable();
  const { id, options, selected, title } = section;
  const [open, setOpen] = useState(id === "userId" || selected.length > 0);
  const [all, setAll] = useState(false);
  const matches = options.filter(({ label }) => label.toLocaleLowerCase().includes(query));
  if (query && !matches.length) return null;
  const expanded = Boolean(query) || open;
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  function toggle(value: number) {
    const available = selected.filter((id) => options.some((option) => option.value === id));
    const next = available.includes(value) ? available.filter((id) => id !== value) : [...available, value];
    if (!next.length) removeFilter(id);
    else updateFilter(id, { type: ColumnFilterType.MULTI_SELECT, data: next });
  }
  return (
    <section className="border-subtle border-b pb-2">
      <button
        type="button"
        disabled={Boolean(query)}
        aria-expanded={expanded}
        data-testid={`booking-filter-${id}`}
        onClick={() => setOpen(!open)}
        className="flex w-full items-center gap-2 py-3 font-medium">
        <Chevron className="text-subtle size-4" />
        {title}
        {selected.length > 0 && (
          <span className="rounded-full bg-blue-100 px-2 text-xs text-blue-700">{selected.length}</span>
        )}
      </button>
      {expanded && (
        <>
          {(all || query ? matches : matches.slice(0, 5)).map(({ label, value }) => (
            <label key={value} className="text-subtle flex min-h-7 cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                data-testid={`booking-filter-${id}-${value}`}
                className="size-4 rounded accent-blue-600"
                checked={selected.includes(value)}
                onChange={() => toggle(value)}
              />
              <span className="truncate" title={label}>
                {label}
              </span>
            </label>
          ))}
          {!matches.length && <p className="text-subtle">{t("no_results")}</p>}
          {!query && matches.length > 5 && (
            <button
              type="button"
              onClick={() => setAll(!all)}
              className="py-2 text-blue-600 dark:text-blue-400">
              {all ? t("agenda_fewer") : t("agenda_more", { count: matches.length - 5 })}
            </button>
          )}
        </>
      )}
    </section>
  );
}

export function BookingCalendarFilters({
  kind,
  setKind,
  canReadOthersBookings,
  currentUser,
  onClose,
  onClear,
}: {
  canReadOthersBookings: boolean;
  kind: CalendarKind;
  setKind: (kind: CalendarKind) => void;
  currentUser?: { id: number; name?: string | null } | null;
  onClose: () => void;
  onClear?: () => void;
}) {
  const { t } = useLocale();
  const { clearAll } = useDataTable();
  const { userIds, teamIds, eventTypeIds } = useBookingFilters();
  const { members, teams } = useBookingFilterOptions({ canReadOthersBookings });
  const calendars = useEventTypes();
  const [search, setSearch] = useState("");
  const query = search.trim().toLocaleLowerCase();
  const sections: Section[] = [];
  const people = currentUser
    ? [
        currentUser,
        ...(canReadOthersBookings ? (members ?? []) : []).filter((member) => member.id !== currentUser.id),
      ]
    : canReadOthersBookings
      ? (members ?? [])
      : [];
  sections.push({
    id: "userId",
    title: t("users"),
    selected: userIds ?? [],
    options: people.map((m) => ({ label: m.name || t("agenda_member_unnamed"), value: m.id })),
  });
  sections.push(
    {
      id: "eventTypeId",
      title: t("calendars"),
      selected: eventTypeIds ?? [],
      options: calendars.flatMap(({ label, value }) => (typeof value === "number" ? [{ label, value }] : [])),
    },
    {
      id: "teamId",
      title: t("agenda_groups"),
      selected: teamIds ?? [],
      options: (teams ?? []).map((team) => ({ label: team.name, value: team.id })),
    }
  );
  return (
    <aside
      id="calendar-filters"
      aria-label={t("agenda_manage_view")}
      className="bg-default border-subtle text-emphasis max-h-[calc(100dvh-10rem)] w-full shrink-0 overflow-y-auto rounded-lg border text-sm md:w-80">
      <header className="border-subtle flex h-10 items-center justify-between border-b px-3">
        <h2 className="text-base font-semibold">{t("agenda_manage_view")}</h2>
        <button type="button" className="p-2" aria-label={t("close")} onClick={onClose}>
          <XIcon className="size-4" />
        </button>
      </header>
      <div className="p-4">
        <div
          role="radiogroup"
          aria-label={t("agenda_view_type")}
          className="mb-5 rounded-lg bg-blue-50/60 p-4 dark:bg-blue-950/20">
          <div className="mb-2 font-medium">{t("agenda_view_type")}</div>
          {(["all", "appointments", "blocks"] as const).map((value) => (
            <label key={value} className="text-subtle flex min-h-7 cursor-pointer items-center gap-2">
              <input
                type="radio"
                data-testid={`booking-kind-${value}`}
                name="agenda-kind"
                className="size-4 accent-blue-600"
                checked={kind === value}
                onChange={() => setKind(value)}
              />
              {value === "all"
                ? t("all")
                : value === "appointments"
                  ? t("agenda_appointments")
                  : t("agenda_blocks")}
            </label>
          ))}
        </div>
        <div className="mb-2 flex items-center justify-between font-medium">
          {t("filters")}
          <button
            type="button"
            className="flex items-center gap-1 text-blue-600 dark:text-blue-400"
            onClick={() => {
              setSearch("");
              onClear?.();
              clearAll();
            }}>
            <XIcon className="size-4" />
            {t("agenda_clear_all")}
          </button>
        </div>
        <label className="border-subtle flex h-9 items-center gap-2 rounded-lg border px-3 focus-within:ring-2">
          <SearchIcon className="text-subtle size-4 shrink-0" />
          <input
            type="search"
            aria-label={t("search")}
            placeholder={t("agenda_search_filters")}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="min-w-0 flex-1 border-0 bg-transparent p-0 text-sm focus:ring-0"
          />
        </label>
        {sections.map((section) => (
          <FilterSection key={section.id} section={section} query={query} />
        ))}
        {query &&
          !sections.some((s) => s.options.some((o) => o.label.toLocaleLowerCase().includes(query))) && (
            <p className="text-subtle py-3">{t("no_results")}</p>
          )}
      </div>
    </aside>
  );
}
