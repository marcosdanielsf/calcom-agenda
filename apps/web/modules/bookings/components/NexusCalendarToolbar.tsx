"use client";

import { useLocale } from "@calcom/lib/hooks/useLocale";
import {
  Dropdown,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuTrigger,
} from "@calcom/ui/components/dropdown";
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EllipsisVerticalIcon,
  FilterIcon,
  MenuIcon,
  PlusIcon,
} from "@coss/ui/icons";
import type { ReactNode } from "react";
import { type BookingContact, useNexusAppointment, useNexusContactBooking } from "~/shell/NexusShell";
import { useBookingFilters } from "../hooks/useBookingFilters";
import { useBookingsView } from "../hooks/useBookingsView";
import type { useCalendarRange } from "../hooks/useCalendarRange";
import { CALENDAR_RANGES } from "../lib/calendarRange";
import { WeekPicker } from "./WeekPicker";

type Props = {
  calendarRange: ReturnType<typeof useCalendarRange>;
  previousLabel: string;
  nextLabel: string;
  periodLabel: string;
  onPrevious: () => void;
  onNext: () => void;
  onToday: () => void;
  filtersOpen: boolean;
  toggleFilters: () => void;
  bookingsV3Enabled: boolean;
  createBooking: (contact?: BookingContact) => void;
  createBlock?: () => void;
};

const control =
  "bg-default border-default text-default hover:bg-subtle inline-flex h-9 items-center justify-center gap-2 rounded-lg border px-3 text-sm font-medium shadow-sm";
const action =
  "inline-flex h-9 items-center justify-center gap-2 rounded-lg bg-[#155eef] px-3 text-sm font-medium text-white hover:bg-blue-700";
const arrow = "hover:bg-subtle grid size-8 shrink-0 place-items-center rounded";

function Options({
  trigger,
  items,
}: {
  trigger: ReactNode;
  items: { label: string; run?: () => void; selected?: boolean; disabled?: boolean; icon?: ReactNode; id?: string }[];
}) {
  return (
    <Dropdown modal={false}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuPortal>
        <DropdownMenuContent
          sideOffset={4}
          align="start"
          className="nexus-calendar-options max-w-[calc(100vw-1rem)]">
          {items.map((item) => (
            <DropdownMenuItem
              key={item.label}
              data-testid={item.id}
              disabled={item.disabled}
              onSelect={item.run}
              className={`flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 ${item.selected ? "bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-200" : ""}`}>
              {item.icon}
              {item.label}
              {item.selected && <CheckIcon aria-hidden className="ml-auto size-4 shrink-0" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenuPortal>
    </Dropdown>
  );
}

export function NexusCategoryPicker() {
  const { t } = useLocale();
  const { isService, isRental, setCategory } = useBookingFilters();
  const label = isRental ? t("agenda_rentals") : isService ? t("agenda_services") : t("agenda_meetings");
  return (
    <Options
      trigger={
        <button
          type="button"
          data-testid="booking-category"
          aria-label={t("agenda_view_type") + " · " + label}
          className={
            control +
            " w-[120px] shrink-0 !justify-between !border-blue-300 !text-blue-600 dark:!text-blue-300"
          }>
          <span className="truncate">{label}</span>
          <ChevronDownIcon className="size-4 shrink-0" />
        </button>
      }
      items={[
        {
          label: t("agenda_meetings"),
          run: () => setCategory("meetings"),
          selected: !isService && !isRental,
          id: "booking-meetings",
        },
        {
          label: t("agenda_services"),
          run: () => setCategory("services"),
          selected: isService,
          id: "booking-services",
        },
        {
          label: t("agenda_rentals"),
          run: () => setCategory("rentals"),
          selected: isRental,
          id: "booking-rentals",
        },
      ]}
    />
  );
}

export function NexusCalendarToolbar({
  calendarRange,
  previousLabel,
  nextLabel,
  periodLabel,
  onPrevious,
  onNext,
  onToday,
  filtersOpen,
  toggleFilters,
  bookingsV3Enabled,
  createBooking,
  createBlock,
}: Props) {
  const { t, i18n } = useLocale();
  const createContactBooking = useNexusContactBooking(createBooking);
  const openAppointment = useNexusAppointment();
  const newAppointment = openAppointment ?? (() => createBooking());
  const [, setView] = useBookingsView({ bookingsV3Enabled });
  const { anchor, setAnchor, range, setRange } = calendarRange;
  const compactPeriod =
    range === "week" && periodLabel.length > 22
      ? [calendarRange.window.start, calendarRange.window.end]
          .map((date) => new Intl.DateTimeFormat(i18n.language, { dateStyle: "short" }).format(date.toDate()))
          .join(" / ")
      : periodLabel;
  const labels = {
    day: t("agenda_view_daily"),
    week: t("agenda_view_weekly"),
    month: t("agenda_view_monthly"),
  };
  const shortcuts = [
    ...(openAppointment
      ? [{ label: t("agenda_direct_booking"), run: () => createBooking(), id: "booking-create-direct" }]
      : []),
    ...(createContactBooking
      ? [
          {
            label: t("agenda_new_booking_existing_contact"),
            run: createContactBooking,
            id: "new-booking-existing-contact",
          },
        ]
      : []),
    ...(createBlock
      ? [{ label: t("agenda_block_title"), run: createBlock, id: "booking-create-block" }]
      : []),
  ];
  // Como no GHL, o Novo oferece compromisso e tempo bloqueado em qualquer visão.
  const showNewMenu = shortcuts.length > 0 && (range !== "month" || !!createBlock);
  const newButton = (
    <button
      type="button"
      className={action + " min-w-[86px]"}
      data-testid="new-booking-button"
      onClick={showNewMenu ? undefined : newAppointment}>
      <PlusIcon className="size-4" />
      {t("new")}
    </button>
  );
  return (
    <div
      data-testid="booking-calendar-toolbar"
      data-range={range}
      className="border-subtle flex flex-wrap items-center gap-3 border-b px-4 pb-2 pt-2 text-sm">
      <button type="button" className={control + " min-w-[59px]"} onClick={onToday}>
        {t("today")}
      </button>
      <div data-testid="booking-period" className="border-default bg-default flex h-9 w-60 max-w-[calc(100%-4.75rem)] items-center rounded-lg border shadow-sm [&>div]:min-w-0 [&>div]:flex-1 [&_button[data-testid=pick-date]]:h-8 [&_button[data-testid=pick-date]]:min-h-0 [&_button[data-testid=pick-date]]:justify-center [&_button[data-testid=pick-date]]:truncate [&_button[data-testid=pick-date]]:border-0 [&_button[data-testid=pick-date]]:px-1 [&_button[data-testid=pick-date]]:font-medium [&_button[data-testid=pick-date]]:shadow-none [&_button[data-testid=pick-date]_svg]:hidden">
        <button type="button" className={arrow} aria-label={previousLabel} onClick={onPrevious}>
          <ChevronLeftIcon className="size-4" />
        </button>
        <WeekPicker anchor={anchor} label={compactPeriod} onDateChange={setAnchor} />
        <button type="button" className={arrow} aria-label={nextLabel} onClick={onNext}>
          <ChevronRightIcon className="size-4" />
        </button>
      </div>
      <Options
        trigger={
          <button
            type="button"
            data-testid="booking-range-toggle"
            aria-label={labels[range]}
            className={control + " w-[120px]"}>
            <span className="truncate" title={labels[range]}>
              {range === "month"
                ? labels.month
                : range === "week"
                  ? t("agenda_range_week")
                  : t("agenda_range_day")}
            </span>
            <ChevronDownIcon className="size-4 shrink-0" />
          </button>
        }
        items={CALENDAR_RANGES.map((value) => ({
          label: labels[value],
          run: () => setRange(value),
          selected: value === range,
          id: "booking-range-" + value,
        }))}
      />
      <NexusCategoryPicker />
      <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2 sm:gap-3">
        <button
          type="button"
          aria-expanded={filtersOpen}
          data-testid="booking-manage-view"
          aria-controls={filtersOpen ? "calendar-filters" : undefined}
          onClick={toggleFilters}
          className={
            control +
            " !px-2" +
            (filtersOpen || range !== "month" ? " !border-blue-300 !text-blue-600 dark:!text-blue-300" : "")
          }>
          <FilterIcon className="size-4" />
          <span>{t("agenda_manage_view")}</span>
        </button>
        <Options
          trigger={
            <button type="button" aria-label={t("more")} className={control + " w-9 !px-0"}>
              <EllipsisVerticalIcon className="size-4" />
            </button>
          }
          items={[
            {
              label: t("agenda_view_list"),
              run: () => void setView("list"),
              icon: <MenuIcon className="size-4" />,
              id: "booking-view-list",
            },
            ...(showNewMenu ? [] : shortcuts),
          ]}
        />
        {showNewMenu ? (
          <Options
            trigger={newButton}
            items={[{ label: t("agenda_new_booking"), run: newAppointment }, ...shortcuts]}
          />
        ) : (
          newButton
        )}
      </div>
    </div>
  );
}
