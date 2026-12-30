import type { PrismaClient } from "@calcom/prisma";
import { describe, expect, it, vi } from "vitest";
import { ScheduleService } from "./ScheduleService";
import { scheduleVersion } from "./scheduleVersion";

const hour = (value: number) => new Date(`2026-01-05T${String(value).padStart(2, "0")}:00:00.000Z`);
const current = {
  id: 10,
  userId: 1,
  name: "Padrão",
  timeZone: "America/Sao_Paulo",
  availability: [{ id: 50, days: [1], startTime: hour(9), endTime: hour(17), date: null }],
  eventType: [],
};
const user = { id: 1, defaultScheduleId: 10, timeZone: "America/Sao_Paulo" };

describe("ScheduleService.update", () => {
  function setup() {
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: 1 }]),
      schedule: {
        findUnique: vi.fn().mockResolvedValue(current),
        update: vi.fn().mockResolvedValue(current),
      },
      user: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    };
    const db = {
      schedule: { findUnique: vi.fn().mockResolvedValue(current) },
      $transaction: vi.fn(async (callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
    };
    return { service: new ScheduleService(db as unknown as PrismaClient), tx, db };
  }

  it("rejects a stale version before changing the public hours", async () => {
    const { service, tx } = setup();
    await expect(
      service.update({
        user,
        input: { scheduleId: 10, expectedVersion: "0".repeat(64), name: "Outro nome" },
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    expect(tx.schedule.update).not.toHaveBeenCalled();
  });

  it("rejects overlapping weekly and date exception intervals", async () => {
    const { service, db } = setup();
    const ranges = [
      { start: hour(9), end: hour(12) },
      { start: hour(11), end: hour(17) },
    ];
    await expect(
      service.update({
        user,
        input: { scheduleId: 10, schedule: [[], ranges, [], [], [], [], []] },
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      service.update({
        user,
        input: { scheduleId: 10, dateOverrides: ranges },
      })
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it("keeps the next midnight as the editor's 23:59 public end time", async () => {
    const { service, tx } = setup();
    const midnight = new Date("2026-01-06T00:00:00.000Z");
    await service.update({
      user,
      input: {
        scheduleId: 10,
        schedule: [[], [{ start: hour(9), end: midnight }], [], [], [], [], []],
        dateOverrides: [{ start: hour(9), end: midnight }],
      },
    });
    const created = tx.schedule.update.mock.calls[0][0].data.availability.createMany.data;
    expect(created).toHaveLength(2);
    expect(
      created.every((row: { endTime: Date }) => row.endTime.toISOString() === "2026-01-05T23:59:00.000Z")
    ).toBe(true);
  });

  it("accepts a current version and preserves the public schedule rows on rename", async () => {
    const { service, tx } = setup();
    const result = await service.update({
      user,
      input: { scheduleId: 10, expectedVersion: scheduleVersion(current), name: "Atualizado" },
    });
    expect(result.version).toBe(scheduleVersion(current));
    expect(tx.schedule.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ availability: undefined, name: "Atualizado" }),
      })
    );
  });

  it("keeps the API v2 atom update compatible without expectedVersion", async () => {
    const { service, tx } = setup();
    await service.update({ user, input: { scheduleId: 10, name: "Legado" } });
    expect(tx.schedule.findUnique).not.toHaveBeenCalled();
    expect(tx.schedule.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: "Legado" }) })
    );
  });
});
