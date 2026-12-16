import { describe, expect, it, vi } from "vitest";
import { validateEventLength } from "./validateEventLength";

const logger = { warn: vi.fn() } as never;
const base = { reqBodyStart: "2026-11-04T14:00:00Z", eventTypeLength: 30, logger };

describe("validateEventLength", () => {
  it("sem allowCustomLength: so a duracao do tipo (ou as cadastradas) vale, como antes", () => {
    expect(() => validateEventLength({ ...base, reqBodyEnd: "2026-11-04T14:30:00Z" })).not.toThrow();
    expect(() => validateEventLength({ ...base, reqBodyEnd: "2026-11-04T15:15:00Z" })).toThrow();
    expect(() =>
      validateEventLength({ ...base, reqBodyEnd: "2026-11-04T15:00:00Z", eventTypeMultipleDuration: [30, 60] })
    ).not.toThrow();
  });

  it("com allowCustomLength: de 1 minuto a 24 h; fim antes do inicio ou acima de 24 h e recusado", () => {
    const ok = (end: string) => validateEventLength({ ...base, allowCustomLength: true, reqBodyEnd: end });
    expect(() => ok("2026-11-04T15:15:00Z")).not.toThrow();
    expect(() => ok("2026-11-05T14:00:00Z")).not.toThrow();
    expect(() => ok("2026-11-05T14:01:00Z")).toThrow();
    expect(() => ok("2026-11-04T14:00:00Z")).toThrow();
    expect(() => ok("2026-11-04T13:00:00Z")).toThrow();
  });
});
