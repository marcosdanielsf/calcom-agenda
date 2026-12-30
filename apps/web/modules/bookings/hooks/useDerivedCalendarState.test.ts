import dayjs from "@calcom/dayjs";
import { getTimeFormatStringFromUserTimeFormat, TimeFormat } from "@calcom/lib/timeFormat";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useDerivedCalendarState } from "./useDerivedCalendarState";

const base: Parameters<typeof useDerivedCalendarState>[0] = {
  rangeParam: null,
  anchorParam: null,
  isMobile: false,
  weekStart: 0,
};

describe("useDerivedCalendarState", () => {
  it("sem ?date, anchor e janela mantem a mesma referencia entre renders", () => {
    const { result, rerender } = renderHook((props) => useDerivedCalendarState(props), {
      initialProps: { ...base },
    });
    const first = result.current;
    rerender({ ...base });
    rerender({ ...base });
    expect(result.current.anchor).toBe(first.anchor);
    expect(result.current.rangeWindow).toBe(first.rangeWindow);
  });

  it("com ?date, objeto novo do mesmo dia nao troca a referencia", () => {
    const { result, rerender } = renderHook((props) => useDerivedCalendarState(props), {
      initialProps: { ...base, anchorParam: dayjs("2026-10-15") },
    });
    const first = result.current;
    rerender({ ...base, anchorParam: dayjs("2026-10-15") });
    expect(result.current.anchor).toBe(first.anchor);
    expect(result.current.rangeWindow).toBe(first.rangeWindow);
  });

  it("mudar o dia ou o range troca a janela; padrao e dia no celular", () => {
    const { result, rerender } = renderHook((props) => useDerivedCalendarState(props), {
      initialProps: { ...base, anchorParam: dayjs("2026-10-15") },
    });
    const first = result.current.rangeWindow;
    rerender({ ...base, anchorParam: dayjs("2026-10-22") });
    expect(result.current.rangeWindow).not.toBe(first);
    rerender({ ...base, anchorParam: dayjs("2026-10-22"), isMobile: true });
    expect(result.current.range).toBe("day");
  });

  it("Hoje segue Sao Paulo perto da virada UTC, mas respeita data explicita", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-10-15T01:00:00.000Z")); // 14/10 22h em Sao Paulo.
      const { result, rerender } = renderHook((props) => useDerivedCalendarState(props), {
        initialProps: { ...base, timezone: "America/Sao_Paulo" },
      });
      expect(result.current.anchor.format("YYYY-MM-DD")).toBe("2026-10-14");
      rerender({ ...base, timezone: "America/Sao_Paulo", anchorParam: dayjs("2026-10-15") });
      expect(result.current.anchor.format("YYYY-MM-DD")).toBe("2026-10-15");
    } finally {
      vi.useRealTimers();
    }
  });

  it("formato 24h da conta nao depende do formato 12h do navegador", () => {
    expect(getTimeFormatStringFromUserTimeFormat(24)).toBe(TimeFormat.TWENTY_FOUR_HOUR);
    expect(getTimeFormatStringFromUserTimeFormat(12)).toBe(TimeFormat.TWELVE_HOUR);
  });
});
