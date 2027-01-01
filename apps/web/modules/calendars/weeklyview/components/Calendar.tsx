import dayjs from "@calcom/dayjs";
import {
  CalendarStoreContext,
  createCalendarStore,
  useCalendarStore,
} from "@calcom/features/calendars/weeklyview/state/store";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import type { TimeFormat } from "@calcom/lib/timeFormat";
import classNames from "@calcom/ui/classNames";
import type React from "react";
import { useEffect, useMemo, useRef } from "react";
import "@calcom/features/calendars/weeklyview/styles/styles.css";
import type { CalendarComponentProps } from "@calcom/features/calendars/weeklyview/types/state";
import { getDaysBetweenDates, getHoursToDisplay } from "@calcom/features/calendars/weeklyview/utils";
import { CurrentTime } from "./currentTime";
import { DateValues } from "./DateValues";
import { AvailableCellsForDay, EmptyCell } from "./event/Empty";
import { EventList } from "./event/EventList";
import { SchedulerColumns } from "./grid";
import { SchedulerHeading } from "./heading/SchedulerHeading";
import { HorizontalLines } from "./horizontalLines";
import { Spinner } from "./spinner/Spinner";
import { VerticalLines } from "./verticalLines";

// Largura mínima de cada coluna por pessoa: em tela estreita a grade rola na horizontal.
const RESOURCE_COLUMN_MIN_PX = 160;
const HOURS_GUTTER_PX = 64;

type CalendarProps = CalendarComponentProps & {
  mobileSupported?: boolean;
  timeFormat?: TimeFormat;
  /** Colunas de um mesmo dia (startDate), uma por pessoa */
  resources?: { id: number; name: string; readOnly?: boolean }[];
};

function CalendarInner(props: CalendarProps) {
  const container = useRef<HTMLDivElement | null>(null);
  const containerNav = useRef<HTMLDivElement | null>(null);
  const containerOffset = useRef<HTMLDivElement | null>(null);
  const schedulerGrid = useRef<HTMLOListElement | null>(null);
  const initialState = useCalendarStore((state) => state.initState);

  const startDate = useCalendarStore((state) => state.startDate);
  const endDate = useCalendarStore((state) => state.endDate);
  const startHour = useCalendarStore((state) => state.startHour || 0);
  const endHour = useCalendarStore((state) => state.endHour || 23);
  const usersCellsStopsPerHour = useCalendarStore((state) => state.gridCellsPerHour || 4);
  const availableTimeslots = useCalendarStore((state) => state.availableTimeslots);
  const hideHeader = useCalendarStore((state) => state.hideHeader);
  const timezone = useCalendarStore((state) => state.timezone);
  const showBackgroundPattern = useCalendarStore((state) => state.showBackgroundPattern);
  const showBorder = useCalendarStore((state) => state.showBorder ?? true);
  const borderColor = useCalendarStore((state) => state.borderColor ?? "default");
  const scrollToCurrentTime = useCalendarStore((state) => state.scrollToCurrentTime ?? true);
  const updateCurrentTimeOnFocus = useCalendarStore((state) => state.updateCurrentTimeOnFocus ?? false);
  const highlightToday = useCalendarStore((state) => state.highlightToday ?? false);

  const resources = props.resources;

  const dateDays = useMemo(() => {
    if (!props.timeFormat) return getDaysBetweenDates(startDate, endDate);
    const first = dayjs(startDate).tz(timezone).format("YYYY-MM-DD");
    const last = dayjs(endDate).tz(timezone).format("YYYY-MM-DD");
    const result = [];
    for (
      let key = first;
      key <= last && result.length < 7;
      key = dayjs(key).add(1, "day").format("YYYY-MM-DD")
    ) {
      result.push(dayjs.tz(key, timezone));
    }
    return result;
  }, [startDate, endDate, timezone, props.timeFormat]);
  const days = useMemo(
    () => (resources ? resources.map(() => dateDays[0]) : dateDays),
    [resources, dateDays]
  );
  // Com um dia só na tela a coluna inteira seria "hoje": o destaque só vale na semana.
  const todayIndex =
    highlightToday && !resources && days.length > 1
      ? days.findIndex((day) =>
          props.timeFormat
            ? day.format("YYYY-MM-DD") === dayjs().tz(timezone).format("YYYY-MM-DD")
            : dayjs().isSame(day, "day")
        )
      : -1;

  const hours = useMemo(
    () => getHoursToDisplay(startHour || 0, endHour || 23, timezone),
    [startHour, endHour, timezone]
  );
  const numberOfGridStopsPerDay = hours.length * usersCellsStopsPerHour;
  const hourSize = 58;

  // Initalise State on initial mount and when props change
  useEffect(() => {
    initialState(props);
  }, [props, initialState]);

  return (
    <MobileNotSupported mobileSupported={props.mobileSupported}>
      <div
        className={classNames("scheduler-wrapper flex h-full w-full flex-col")}
        style={
          {
            "--one-minute-height": `calc(${hourSize}px/60)`,
            "--gridDefaultSize": `${hourSize}px`,
          } as React.CSSProperties // This can't live in the css file because it's a dynamic value and css variable gets super
        }>
        {hideHeader !== true && <SchedulerHeading />}
        {props.isPending && <Spinner />}
        <div
          ref={container}
          className="bg-default dark:bg-cal-muted relative isolate flex h-full flex-auto flex-col">
          <div
            style={
              resources
                ? { width: "100%", minWidth: HOURS_GUTTER_PX + resources.length * RESOURCE_COLUMN_MIN_PX }
                : { width: "165%" }
            }
            className="flex max-w-full flex-none flex-col sm:max-w-none md:max-w-full">
            <DateValues
              accountTimeZone={props.timeFormat ? timezone : undefined}
              containerNavRef={containerNav}
              days={days}
              showBorder={showBorder}
              borderColor={borderColor}
              todayIndex={todayIndex}
              resources={resources}
            />
            <div className="relative flex flex-auto">
              <CurrentTime
                timezone={timezone}
                timeFormat={props.timeFormat}
                scrollToCurrentTime={scrollToCurrentTime}
                updateOnFocus={updateCurrentTimeOnFocus}
              />
              <div
                className={classNames(
                  "bg-default dark:bg-cal-muted ring-muted sticky left-0 z-10 w-16 flex-none ring-1",
                  showBorder &&
                    (borderColor === "subtle"
                      ? "border-subtle border-l border-r"
                      : "border-default border-l border-r")
                )}
              />
              <div
                className="grid flex-auto grid-cols-1 grid-rows-1 [--disabled-gradient-background:#F8F9FB] [--disabled-gradient-foreground:#E6E7EB] dark:[--disabled-gradient-background:#262626] dark:[--disabled-gradient-foreground:#393939]"
                style={
                  showBackgroundPattern === false
                    ? undefined
                    : {
                        backgroundColor: "var(--disabled-gradient-background)",
                        background:
                          "repeating-linear-gradient(-45deg, var(--disabled-gradient-background), var(--disabled-gradient-background) 2.5px, var(--disabled-gradient-foreground) 2.5px, var(--disabled-gradient-foreground) 5px)",
                      }
                }>
                <HorizontalLines
                  hours={hours}
                  timeFormat={props.timeFormat}
                  numberOfGridStopsPerCell={usersCellsStopsPerHour}
                  containerOffsetRef={containerOffset}
                  borderColor={borderColor}
                />
                <VerticalLines days={days} borderColor={borderColor} />

                <SchedulerColumns
                  offsetHeight={containerOffset.current?.offsetHeight}
                  gridStopsPerDay={numberOfGridStopsPerDay}>
                  {/*Loop over events per day  */}
                  {days.map((day, i) => {
                    return (
                      <li
                        key={resources ? resources[i].id : day.toISOString()}
                        className="relative"
                        style={{ gridColumnStart: i + 1 }}>
                        <EventList
                          day={day}
                          resourceId={resources?.[i].id}
                          timezone={props.timeFormat ? timezone : undefined}
                          timeFormat={props.timeFormat}
                        />
                        {/* <BlockedList day={day} containerRef={container} /> */}
                      </li>
                    );
                  })}
                </SchedulerColumns>

                {/* Empty Cells */}
                <SchedulerColumns
                  ref={schedulerGrid}
                  offsetHeight={containerOffset.current?.offsetHeight}
                  gridStopsPerDay={numberOfGridStopsPerDay}>
                  <>
                    {[...Array(days.length)].map((_, i) => (
                      <li
                        className={classNames("relative", resources?.[i].readOnly && "pointer-events-none")}
                        key={i}
                        style={{
                          gridColumnStart: i + 1,
                          gridRow: `1 / span ${numberOfGridStopsPerDay}`,
                        }}>
                        {/* While startDate < endDate:  */}
                        {availableTimeslots ? (
                          <AvailableCellsForDay
                            timeFormat={props.timeFormat}
                            key={days[i].toISOString()}
                            timezone={timezone}
                            day={days[i]}
                            startHour={startHour}
                            availableSlots={availableTimeslots}
                          />
                        ) : (
                          <>
                            {[...Array(numberOfGridStopsPerDay)].map((_, j) => {
                              const key = `${i}-${j}`;
                              return (
                                <EmptyCell
                                  timeFormat={props.timeFormat}
                                  key={key}
                                  highlighted={i === todayIndex}
                                  day={days[i]}
                                  gridCellIdx={j}
                                  totalGridCells={numberOfGridStopsPerDay}
                                  selectionLength={endHour - startHour}
                                  startHour={startHour}
                                  timezone={timezone}
                                />
                              );
                            })}
                          </>
                        )}
                      </li>
                    ))}
                  </>
                </SchedulerColumns>
              </div>
            </div>
          </div>
        </div>
      </div>
    </MobileNotSupported>
  );
}

export function Calendar(props: CalendarProps) {
  const storeRef = useRef<ReturnType<typeof createCalendarStore> | null>(null);

  if (!storeRef.current) {
    storeRef.current = createCalendarStore();
    storeRef.current.getState().initState(props);
  }

  useEffect(() => {
    if (storeRef.current) {
      storeRef.current.getState().initState(props);
    }
  }, [props]);

  return (
    <CalendarStoreContext.Provider value={storeRef.current}>
      <CalendarInner {...props} />
    </CalendarStoreContext.Provider>
  );
}

/** @todo Will be removed once we have mobile support */
const MobileNotSupported = ({
  children,
  mobileSupported = false,
}: {
  children: React.ReactNode;
  mobileSupported?: boolean;
}) => {
  const { t } = useLocale();
  if (mobileSupported) {
    return <div className="h-full">{children}</div>;
  }
  return (
    <>
      <div className="flex h-full flex-col items-center justify-center sm:hidden">
        <h1 className="text-2xl font-bold">{t("calendar_mobile_not_supported_title")}</h1>
        <p className="text-subtle">{t("calendar_mobile_not_supported_description")}</p>
      </div>
      <div className="hidden h-full sm:block">{children}</div>
    </>
  );
};
