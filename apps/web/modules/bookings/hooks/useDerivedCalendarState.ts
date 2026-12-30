import dayjs from "@calcom/dayjs";
import { useMemo } from "react";
import { type CalendarRange, getRangeWindow } from "../lib/calendarRange";

type Params = {
  rangeParam: CalendarRange | null;
  anchorParam: dayjs.Dayjs | null;
  isMobile: boolean;
  weekStart: number;
  timezone?: string;
};

export function useDerivedCalendarState({ rangeParam, anchorParam, isMobile, weekStart, timezone }: Params) {
  const range: CalendarRange = rangeParam ?? (isMobile ? "day" : "week");
  // A data explícita do operador é uma data de parede; só Hoje usa o fuso da conta.
  const anchorKey =
    anchorParam?.format("YYYY-MM-DD") ??
    dayjs()
      .tz(timezone || "UTC")
      .format("YYYY-MM-DD");

  const anchor = useMemo(() => dayjs(anchorKey).startOf("day"), [anchorKey]);
  const rangeWindow = useMemo(() => getRangeWindow(range, anchor, weekStart), [range, anchor, weekStart]);

  return { range, anchor, rangeWindow };
}
