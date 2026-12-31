"use client";

import { Dialog } from "@calcom/features/components/controlled-dialog";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { trpc } from "@calcom/trpc/react";
import { Button } from "@calcom/ui/components/button";
import { DialogContent } from "@calcom/ui/components/dialog";
import { TextField } from "@calcom/ui/components/form";
import { showToast } from "@calcom/ui/components/toast";
import { useState } from "react";

function useGroups(teamId?: number) {
  const { t } = useLocale();
  const utils = trpc.useUtils();
  const query = trpc.viewer.eventTypes.personalCalendarGroups.useQuery({ teamId }, { staleTime: 15_000 });
  const mutation = trpc.viewer.eventTypes.updatePersonalCalendarGroups.useMutation({
    onSuccess: async (data) => {
      utils.viewer.eventTypes.personalCalendarGroups.setData({ teamId }, data);
      await utils.viewer.eventTypes.getEventTypesFromGroup.invalidate();
    },
    onError: (error) => {
      showToast(
        t(error.data?.code === "CONFLICT" ? "agenda_group_conflict" : "agenda_group_invalid"),
        "error"
      );
      void utils.viewer.eventTypes.personalCalendarGroups.invalidate();
    },
  });
  return { query, mutation };
}

export function PersonalCalendarGroups({
  filter,
  onFilterChange,
  teamId,
}: {
  filter: string;
  onFilterChange: (value: string) => void;
  teamId?: number;
}) {
  const { t } = useLocale();
  const { query, mutation } = useGroups(teamId);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const groups = query.data?.groups ?? [];
  const pending = query.isPending || mutation.isPending;
  return (
    <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="personal-calendar-groups">
      <label className="text-sm text-default">
        <span className="sr-only">{t(teamId ? "agenda_team_groups" : "agenda_personal_groups")}</span>
        <select
          aria-label={t(teamId ? "agenda_team_groups" : "agenda_personal_groups")}
          value={filter}
          disabled={pending || query.isError}
          className="rounded-md border border-default bg-default px-3 py-2 text-sm text-default"
          onChange={(event) => onFilterChange(event.target.value)}>
          <option value="all">{t("agenda_column_group")}: {t("agenda_group_all")}</option>
          <option value="ungrouped">{t("agenda_column_group")}: {t("agenda_group_ungrouped")}</option>
          {groups.map((group) => (
            <option key={group.id} value={group.id}>
              {t("agenda_column_group")}: {group.name}
            </option>
          ))}
        </select>
      </label>
      <Button color="secondary" disabled={pending || query.isError} onClick={() => setOpen(true)}>
        {t("agenda_group_manage")}
      </Button>
      {query.isError && (
        <Button color="secondary" onClick={() => void query.refetch()}>
          {t("retry")}
        </Button>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title={t("agenda_group_manage")}>
          <p className="mb-4 text-sm text-subtle">
            {t(teamId ? "agenda_group_scope_team" : "agenda_group_scope")}
          </p>
          <form
            className="flex items-end gap-2"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!name.trim()) return;
              try {
                await mutation.mutateAsync(
                  editingId
                    ? { action: "rename", id: editingId, name: name.trim(), teamId }
                    : { action: "create", name: name.trim(), teamId }
                );
                setName("");
                setEditingId(null);
              } catch {
                /* The mutation displays an actionable error. */
              }
            }}>
            <div className="min-w-0 flex-1">
              <TextField
                label={t("agenda_group_name")}
                value={name}
                maxLength={80}
                required
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <Button type="submit" disabled={pending || !name.trim()}>
              {t(editingId ? "save" : "create")}
            </Button>
            {editingId && (
              <Button
                color="minimal"
                onClick={() => {
                  setEditingId(null);
                  setName("");
                }}>
                {t("cancel")}
              </Button>
            )}
          </form>
          <ul className="mt-4 max-h-80 space-y-2 overflow-y-auto">
            {groups.map((group) => (
              <li key={group.id} className="flex items-center gap-2 rounded-md border border-default p-2">
                <span className="min-w-0 flex-1 break-words text-sm text-default">{group.name}</span>
                <Button
                  color="minimal"
                  disabled={pending}
                  onClick={() => {
                    setEditingId(group.id);
                    setName(group.name);
                  }}>
                  {t("rename")}
                </Button>
                <Button
                  color="minimal"
                  disabled={pending}
                  onClick={async () => {
                    try {
                      await mutation.mutateAsync({ action: "delete", id: group.id, teamId });
                      if (filter === group.id) onFilterChange("all");
                      if (editingId === group.id) {
                        setEditingId(null);
                        setName("");
                      }
                    } catch {
                      /* The mutation displays an actionable error. */
                    }
                  }}>
                  {t("delete")}
                </Button>
              </li>
            ))}
          </ul>
          <p className="mt-4 text-sm text-subtle">{t("agenda_group_delete_description")}</p>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function PersonalCalendarGroupAssignment({
  eventTypeId,
  teamId,
}: {
  eventTypeId: number;
  teamId?: number;
}) {
  const { t } = useLocale();
  const { query, mutation } = useGroups(teamId);
  return (
    <label className="mx-2 max-w-36 text-xs text-subtle">
      {t(teamId ? "agenda_team_groups" : "agenda_personal_group")}
      <select
        aria-label={t("agenda_group_assign")}
        value={query.data?.assignments[eventTypeId] ?? ""}
        disabled={query.isPending || query.isError || mutation.isPending}
        className="block w-full rounded-md border border-default bg-default p-1 text-xs text-default"
        onChange={(event) =>
          mutation.mutate({ action: "assign", eventTypeId, id: event.target.value || null, teamId })
        }>
        <option value="">{t("agenda_group_ungrouped")}</option>
        {query.data?.groups.map((group) => (
          <option key={group.id} value={group.id}>
            {group.name}
          </option>
        ))}
      </select>
    </label>
  );
}
