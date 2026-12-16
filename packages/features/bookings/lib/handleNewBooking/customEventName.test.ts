import { describe, expect, it } from "vitest";
import { customEventName, MAX_CUSTOM_EVENT_NAME } from "./customEventName";

describe("customEventName", () => {
  it("mantem o texto escrito", () => {
    expect(customEventName("Reuniao com Ana")).toBe("Reuniao com Ana");
  });
  it("remove chaves de modelo", () => {
    expect(customEventName("Oi {{name}} {x}")).toBe("Oi name x");
  });
  it("quebra de linha e controle viram espaco", () => {
    expect(customEventName("a\r\nb\tc\u0000d")).toBe("a  b c d");
  });
  it("limita a 200 caracteres", () => {
    expect(customEventName("x".repeat(500))).toHaveLength(MAX_CUSTOM_EVENT_NAME);
  });
});
