import { z } from "zod";

export const personalCalendarGroupsKey = "nexusPersonalCalendarGroups";
export const calendarGroupScopeSchema = z.object({ teamId: z.number().int().positive().optional() });
const groupSchema = z.object({ id: z.string().uuid(), name: z.string().trim().min(1).max(80) });
export const personalCalendarGroupsSchema = z.object({
  groups: z.array(groupSchema).max(100),
  assignments: z.record(z.string().regex(/^[1-9]\d*$/), z.string().uuid()),
});
export type PersonalCalendarGroups = z.infer<typeof personalCalendarGroupsSchema>;

export const personalCalendarGroupAction = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), name: groupSchema.shape.name }),
  z.object({ action: z.literal("rename"), id: groupSchema.shape.id, name: groupSchema.shape.name }),
  z.object({ action: z.literal("delete"), id: groupSchema.shape.id }),
  z.object({
    action: z.literal("assign"),
    eventTypeId: z.number().int().positive(),
    id: groupSchema.shape.id.nullable(),
  }),
]);

export function readPersonalCalendarGroups(metadata: unknown): PersonalCalendarGroups {
  if (
    metadata !== null &&
    metadata !== undefined &&
    (typeof metadata !== "object" || Array.isArray(metadata))
  )
    throw new Error("invalid metadata");
  if (!metadata || !(personalCalendarGroupsKey in metadata)) {
    return { groups: [], assignments: {} };
  }
  return personalCalendarGroupsSchema.parse(metadata[personalCalendarGroupsKey]);
}

export function changePersonalCalendarGroups(
  state: PersonalCalendarGroups,
  action: z.infer<typeof personalCalendarGroupAction>,
  newId: string
): PersonalCalendarGroups {
  const next = structuredClone(state);
  if (action.action === "create" || action.action === "rename") {
    if (
      next.groups.some(
        (group) =>
          group.name.toLocaleLowerCase() === action.name.toLocaleLowerCase() &&
          (action.action === "create" || group.id !== action.id)
      )
    )
      throw new Error("duplicate");
  }
  if (
    action.action !== "create" &&
    action.id !== null &&
    !next.groups.some((group) => group.id === action.id)
  ) {
    throw new Error("missing");
  }
  if (action.action === "create") next.groups.push({ id: newId, name: action.name });
  if (action.action === "rename")
    next.groups = next.groups.map((group) =>
      group.id === action.id ? { ...group, name: action.name } : group
    );
  if (action.action === "delete") {
    next.groups = next.groups.filter((group) => group.id !== action.id);
    next.assignments = Object.fromEntries(
      Object.entries(next.assignments).filter(([, id]) => id !== action.id)
    );
  }
  if (action.action === "assign") {
    if (action.id === null) delete next.assignments[action.eventTypeId];
    else next.assignments[action.eventTypeId] = action.id;
  }
  if (Object.keys(next.assignments).length > 5000) throw new Error("limit");
  return personalCalendarGroupsSchema.parse(next);
}

export function personalCalendarGroupWhere(
  state: PersonalCalendarGroups,
  filter?: string
): { id?: { in: number[] } | { notIn: number[] } } {
  if (!filter || filter === "all") return {};
  const assigned = Object.entries(state.assignments).filter(([, id]) =>
    state.groups.some((group) => group.id === id)
  );
  if (filter === "ungrouped") return { id: { notIn: assigned.map(([id]) => Number(id)) } };
  return { id: { in: assigned.filter(([, id]) => id === filter).map(([id]) => Number(id)) } };
}
