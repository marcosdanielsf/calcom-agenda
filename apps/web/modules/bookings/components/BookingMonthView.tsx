"use client";

import dayjs from "@calcom/dayjs";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { useGetTheme } from "@calcom/lib/hooks/useTheme";
import classNames from "@calcom/ui/classNames";
import { useMemo } from "react";
import { useNexusShell } from "~/shell/NexusShell";
import { useGoogleBusyEvents } from "../hooks/useGoogleBusyEvents";
import { buildMonthGrid, groupBookingsByDay } from "../lib/calendarRange";
import { buildGoogleBusyEvents } from "../lib/googleBusy";
import type { BookingOutput } from "../types";
import type { Block, CalendarKind } from "./PersonalTimeBlocks";

type BookingMonthViewProps = {
  kind?: CalendarKind;
  blocks?: Block[];
  showPersonal?: boolean;
  bookings: BookingOutput[];
  anchor: dayjs.Dayjs;
  weekStart: number;
  timezone: string;
  onDayClick: (day: dayjs.Dayjs) => void;
};

const MAX_TITLES = 2;

export function BookingMonthView({
  bookings,
  anchor,
  weekStart,
  timezone,
  onDayClick,
  kind = "all",
  blocks = [],
  showPersonal = true,
}: BookingMonthViewProps) {
  const { t, i18n } = useLocale();
  const nexus = useNexusShell();
  const { resolvedTheme, forcedTheme } = useGetTheme();
  const colorKey = !forcedTheme && resolvedTheme === "dark" ? "darkEventTypeColor" : "lightEventTypeColor";

  const grid = useMemo(() => buildMonthGrid(anchor, weekStart), [anchor, weekStart]);
  const byDay = useMemo(() => groupBookingsByDay(bookings, timezone), [bookings, timezone]);
  const rangeStart = grid[0][0].startOf("day");
  const dayCount = grid.length * 7;
  const google = useGoogleBusyEvents({ bookings, rangeStart, dayCount, timezone });
  const busyDays = useMemo(
    () =>
      groupBookingsByDay(
        [...google, ...buildGoogleBusyEvents(blocks, { rangeStart, dayCount, timezone, label: "" })].map(
          (item) => ({ title: item.title, startTime: item.start })
        ),
        timezone
      ),
    [google, blocks, rangeStart, dayCount, timezone]
  );
  const todayKey = dayjs().tz(timezone).format("YYYY-MM-DD");

  const weekdayFormatter = useMemo(
    () => new Intl.DateTimeFormat(i18n.language, { weekday: "short" }),
    [i18n.language]
  );

  return (
    <div
      data-testid="booking-month-grid"
      className={
        nexus
          ? "border-subtle min-h-0 flex-1 overflow-auto border-r"
          : "border-subtle overflow-hidden rounded-2xl border"
      }>
      <div
        className={classNames(
          "border-subtle grid grid-cols-7 border-b",
          nexus ? "bg-default sticky top-0 z-10" : "bg-muted"
        )}>
        {grid[0].map((day) => (
          <div
            key={day.day()}
            className={classNames(
              "text-subtle truncate px-1 py-2 text-center font-medium",
              nexus ? "border-subtle border-r text-xs last:border-0 md:text-base" : "text-xs capitalize"
            )}>
            {weekdayFormatter.format(day.toDate())}
          </div>
        ))}
      </div>
      {grid.map((row) => (
        <div
          key={row[0].format("YYYY-MM-DD")}
          className="border-subtle grid grid-cols-7 border-b last:border-b-0">
          {row.map((day) => {
            const key = day.format("YYYY-MM-DD");
            const dayBookings = kind === "blocks" ? [] : (byDay.get(key) ?? []);
            const busy = kind === "appointments" || !showPersonal ? [] : (busyDays.get(key) ?? []);
            const count = dayBookings.length + busy.length;
            const isToday = key === todayKey;
            const inMonth = day.month() === anchor.month();
            if (nexus) {
              const visible = 15;
              const items = [
                ...busy.map((entry, index) => ({
                  key: "busy-" + index,
                  title: entry.title,
                  time: entry.startTime,
                  busy: true,
                  color: undefined,
                })),
                ...dayBookings.map((booking) => ({
                  key: booking.uid,
                  title:
                    booking.status === "CANCELLED"
                      ? `${t("cancelled")} · ${booking.title}`
                      : booking.status === "PENDING"
                        ? `${t("unconfirmed")} · ${booking.title}`
                        : booking.title,
                  time: booking.startTime,
                  busy: false,
                  color: booking.eventType?.eventTypeColor?.[colorKey],
                })),
              ].sort((a, b) => dayjs(a.time).valueOf() - dayjs(b.time).valueOf());
              return (
                <button
                  type="button"
                  key={key}
                  data-testid={`booking-month-day-${key}`}
                  data-count={count}
                  onClick={() => onDayClick(day)}
                  className="border-subtle hover:bg-subtle flex min-h-16 min-w-0 flex-col gap-1 border-r px-0.5 py-1 text-left last:border-r-0 sm:min-h-24">
                  <span className="flex flex-col-reverse items-center justify-between gap-1 px-1 sm:flex-row">
                    {count > 0 && (
                      <span
                        data-testid="booking-month-count"
                        className="rounded-full bg-blue-50 px-1.5 text-xs font-medium text-blue-800 sm:sr-only dark:bg-blue-950 dark:text-blue-200">
                        {count}
                      </span>
                    )}
                    <span
                      className={classNames(
                        "grid size-6 place-items-center rounded-full text-sm sm:ml-auto",
                        isToday ? "bg-blue-600 text-white" : inMonth ? "text-default" : "text-muted"
                      )}>
                      {day.date()}
                    </span>
                  </span>
                  {items.slice(0, visible).map((item) => (
                    <span
                      key={item.key}
                      title={item.title}
                      data-testid={item.busy ? undefined : "booking-month-title"}
                      className={classNames(
                        "hidden h-5 w-full truncate rounded-[4px] border-l-[5px] px-1.5 text-xs font-medium leading-5 sm:block",
                        item.busy
                          ? "border-[#c8828a] bg-[#e3e3e3] text-[#475467] dark:bg-slate-700 dark:text-slate-100"
                          : "border-[#c8828a] bg-[#007fbb] text-white"
                      )}
                      style={item.color ? { borderLeftColor: item.color } : undefined}>
                      {item.title}
                    </span>
                  ))}
                  {count > visible && (
                    <span className="text-emphasis hidden truncate px-1 text-sm font-medium sm:block">
                      {t("agenda_more", { count: count - visible })}
                    </span>
                  )}
                </button>
              );
            }
            return (
              <button
                type="button"
                key={key}
                data-testid={`booking-month-day-${key}`}
                data-count={count}
                onClick={() => onDayClick(day)}
                className={classNames(
                  "border-subtle hover:bg-subtle flex min-h-16 min-w-0 flex-col items-stretch gap-1 border-r p-1 text-left last:border-r-0 sm:min-h-24 sm:p-2",
                  !inMonth && "opacity-40"
                )}>
                <span className="flex items-center justify-between gap-1">
                  <span
                    className={classNames(
                      "flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-xs font-medium",
                      isToday ? "bg-brand-default text-brand" : "text-default"
                    )}>
                    {day.date()}
                  </span>
                  {count > 0 && (
                    <span
                      data-testid="booking-month-count"
                      className="bg-emphasis text-emphasis rounded-full px-1.5 text-xs font-semibold">
                      {count}
                    </span>
                  )}
                </span>
                {busy
                  .slice(0, Math.max(0, MAX_TITLES - Math.min(dayBookings.length, MAX_TITLES)))
                  .map((entry, index) => (
                    <span
                      key={index}
                      className="bg-muted text-subtle hidden truncate rounded border-l-4 border-red-300 px-1 text-xs sm:block">
                      {entry.title}
                    </span>
                  ))}
                {dayBookings.slice(0, MAX_TITLES).map((booking) => {
                  const color = booking.eventType?.eventTypeColor?.[colorKey];
                  return (
                    <span
                      key={booking.uid}
                      data-testid="booking-month-title"
                      className={classNames(
                        "bg-subtle text-default hidden truncate rounded px-1 text-xs sm:block",
                        color && "border-l-2 pl-1.5"
                      )}
                      style={color ? { borderLeftColor: color } : undefined}>
                      {booking.title}
                    </span>
                  );
                })}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
