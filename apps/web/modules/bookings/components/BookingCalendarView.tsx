"use client";

import dayjs from "@calcom/dayjs";
import type { CalendarEvent } from "@calcom/features/calendars/weeklyview/types/events";
import { useIsomorphicLayoutEffect } from "@calcom/lib/hooks/useIsomorphicLayoutEffect";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { useGetTheme } from "@calcom/lib/hooks/useTheme";
import type { TimeFormat } from "@calcom/lib/timeFormat";
import { Calendar } from "@calcom/web/modules/calendars/weeklyview/components/Calendar";
import { useEffect, useMemo, useRef, useState } from "react";
import { useNexusShell } from "~/shell/NexusShell";
import { useGoogleBusyEvents } from "../hooks/useGoogleBusyEvents";
import { withTimeState } from "../lib/eventTimeState";
import { buildGoogleBusyEvents } from "../lib/googleBusy";
import { NEW_BOOKING_GRID_STEP_MINUTES } from "../lib/newBooking";
import { nexusBookingStatusKey } from "../lib/validStatuses";
import { useBookingDetailsSheetStore } from "../store/bookingDetailsSheetStore";
import type { BookingOutput } from "../types";
import type { Block, CalendarKind } from "./PersonalTimeBlocks";

// Folga entre a grade e o fim da tela, igual ao respiro lateral da casca do Nexus (sm:p-6).
const GRID_BOTTOM_GAP_PX = 24;
const GRID_MIN_HEIGHT_PX = 320;
const NOW_TICK_MS = 60_000;
// Nenhum usuário tem id 0.
const OTHERS_COLUMN_ID = 0;

type BookingCalendarViewProps = {
  kind?: CalendarKind;
  blocks?: Block[];
  onBlockClick?: (block: Block) => void;
  showPersonal?: boolean;
  /** Visão de dia com várias pessoas: uma coluna para cada uma */
  people?: { id: number; name: string }[];
  /** Dono dos bloqueios e do Google Agenda, para cair na coluna certa */
  personalOwnerId?: number;
  bookings: BookingOutput[];
  rangeStart: dayjs.Dayjs;
  dayCount: number;
  timezone: string;
  timeFormat: TimeFormat;
  /** Clique numa célula vazia da grade (como no Google Agenda) abre o novo agendamento naquele horário */
  onEmptyCellClick?: (start: Date) => void;
};

export function BookingCalendarView({
  kind = "all",
  blocks = [],
  onBlockClick,
  showPersonal = true,
  people,
  personalOwnerId,
  bookings,
  rangeStart,
  dayCount,
  timezone,
  timeFormat,
  onEmptyCellClick,
}: BookingCalendarViewProps) {
  const setSelectedBookingUid = useBookingDetailsSheetStore((state) => state.setSelectedBookingUid);
  const selectedBookingUid = useBookingDetailsSheetStore((state) => state.selectedBookingUid);
  const { resolvedTheme, forcedTheme } = useGetTheme();
  const { t } = useLocale();
  const nexus = useNexusShell();

  // A grade ocupa a tela até embaixo: altura medida a partir de onde ela começa, não um desconto fixo.
  const gridRef = useRef<HTMLDivElement>(null);
  const [gridHeight, setGridHeight] = useState<number | null>(null);
  useIsomorphicLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const measure = () => {
      const top = grid.getBoundingClientRect().top + window.scrollY;
      setGridHeight(Math.max(GRID_MIN_HEIGHT_PX, Math.floor(window.innerHeight - top - GRID_BOTTOM_GAP_PX)));
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = new ResizeObserver(measure);
    observer.observe(document.body);
    return () => {
      window.removeEventListener("resize", measure);
      observer.disconnect();
    };
  }, []);

  // Relógio da grade: o compromisso que termina com a tela aberta passa a aparecer como concluído.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), NOW_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const startDate = useMemo(() => rangeStart.toDate(), [rangeStart]);
  const endDate = useMemo(() => rangeStart.add(dayCount - 1, "day").toDate(), [rangeStart, dayCount]);

  const googleBusyEvents = useGoogleBusyEvents({ rangeStart, dayCount, timezone, bookings });

  const events = useMemo<CalendarEvent[]>(() => {
    const hasDarkTheme = !forcedTheme && resolvedTheme === "dark";

    const bookingEvents = bookings
      .filter((booking) => {
        const bookingStart = dayjs(booking.startTime);
        return (
          (bookingStart.isAfter(rangeStart) || bookingStart.isSame(rangeStart)) &&
          bookingStart.isBefore(rangeStart.add(dayCount, "day"))
        );
      })
      .sort((a, b) => {
        const startDiff = new Date(a.startTime).getTime() - new Date(b.startTime).getTime();
        if (startDiff !== 0) return startDiff;
        return new Date(a.endTime).getTime() - new Date(b.endTime).getTime();
      })
      .map((booking, idx) => {
        const label = nexus ? nexusBookingStatusKey(booking) : null;
        // Parse eventTypeColor and extract the appropriate color based on theme
        const eventTypeColor =
          booking.eventType?.eventTypeColor &&
          booking.eventType.eventTypeColor[hasDarkTheme ? "darkEventTypeColor" : "lightEventTypeColor"];

        return {
          id: idx,
          title: label ? `${t(label)} · ${booking.title}` : booking.title,
          start: new Date(booking.startTime),
          end: new Date(booking.endTime),
          options: {
            status: booking.status,
            ...(eventTypeColor && { color: eventTypeColor }),
            bookingUid: booking.uid,
            resourceId: booking.user?.id,
          },
        };
      });

    const personal = blocks.flatMap((block, index) =>
      buildGoogleBusyEvents([block], { rangeStart, dayCount, timezone, label: block.title }).map(
        (piece, part) => ({
          ...piece,
          id: -1 - index * 100 - part,
          source: "block:" + block.id,
          options: {
            className: "bg-muted text-emphasis border-l-4 border-red-300",
            "data-test-id": "personal-time-block",
            resourceId: personalOwnerId,
          },
        })
      )
    );
    const all = withTimeState(
      [
        ...(kind === "blocks" ? [] : bookingEvents),
        ...(kind === "appointments" || !showPersonal
          ? []
          : googleBusyEvents.map((event) => ({
              ...event,
              options: { ...event.options, resourceId: personalOwnerId },
            }))),
        ...personal,
      ],
      now
    );
    if (!people) return all;
    // Nada some: o que não é de nenhuma coluna vai para "Outros".
    const owners = new Set(people.map((person) => person.id));
    return all.map((event) =>
      owners.has(event.options?.resourceId ?? OTHERS_COLUMN_ID)
        ? event
        : { ...event, options: { ...event.options, resourceId: OTHERS_COLUMN_ID } }
    );
  }, [
    people,
    blocks,
    kind,
    showPersonal,
    personalOwnerId,
    timezone,
    bookings,
    googleBusyEvents,
    rangeStart,
    dayCount,
    nexus,
    t,
    resolvedTheme,
    forcedTheme,
    now,
  ]);

  // Só a própria coluna aceita clique em vazio: o novo compromisso não recebe outro responsável.
  const columns = useMemo(() => {
    if (!people) return undefined;
    const hasOthers = events.some((event) => event.options?.resourceId === OTHERS_COLUMN_ID);
    return [
      ...people,
      ...(hasOthers ? [{ id: OTHERS_COLUMN_ID, name: t("agenda_others_column") }] : []),
    ].map((column) => ({ ...column, readOnly: column.id !== personalOwnerId }));
  }, [people, events, personalOwnerId, t]);

  return (
    <>
      <div
        ref={gridRef}
        data-testid="booking-calendar-grid"
        className="border-subtle flex min-h-80 flex-1 flex-col overflow-y-auto overflow-x-auto rounded-2xl border"
        style={{ height: gridHeight === null ? "calc(100dvh - 12rem)" : `${gridHeight}px` }}>
        <Calendar
          timezone={timezone}
          timeFormat={timeFormat}
          sortEvents
          startHour={0}
          endHour={23}
          events={events}
          startDate={startDate}
          endDate={endDate}
          resources={columns}
          gridCellsPerHour={4}
          hoverEventDuration={onEmptyCellClick ? NEW_BOOKING_GRID_STEP_MINUTES : 0}
          onEmptyCellClick={onEmptyCellClick}
          showBackgroundPattern={false}
          highlightToday
          showBorder={false}
          borderColor="subtle"
          selectedBookingUid={selectedBookingUid}
          onEventClick={(event) => {
            const block = blocks.find((item) => event.source === "block:" + item.id);
            if (block) {
              onBlockClick?.(block);
              return;
            }
            const bookingUid = event.options?.bookingUid;
            if (bookingUid) {
              setSelectedBookingUid(bookingUid);
            }
          }}
          showTimezone
          mobileSupported
          hideHeader
          updateCurrentTimeOnFocus
        />
      </div>
    </>
  );
}
