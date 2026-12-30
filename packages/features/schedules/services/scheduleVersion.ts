import { createHash } from "node:crypto";

type VersionedSchedule = {
  id: number;
  name: string;
  timeZone: string | null;
  availability: {
    id: number;
    days: number[];
    startTime: Date;
    endTime: Date;
    date: Date | null;
  }[];
};

export function scheduleVersion(schedule: VersionedSchedule): string {
  const rows = schedule.availability
    .map(({ id, days, startTime, endTime, date }) => [
      id,
      [...days].sort((a, b) => a - b),
      startTime.toISOString(),
      endTime.toISOString(),
      date?.toISOString() ?? null,
    ])
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  return createHash("sha256")
    .update(JSON.stringify([schedule.id, schedule.name, schedule.timeZone, rows]))
    .digest("hex");
}
