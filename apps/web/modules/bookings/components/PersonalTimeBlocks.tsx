"use client";

import dayjs from "@calcom/dayjs";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { Button } from "@calcom/ui/components/button";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@calcom/ui/components/sheet";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

export type Block = { id: string; version: number; title: string; start: string; end: string };
export type CalendarKind = "all" | "appointments" | "blocks";

async function request(owner: number, body: object) {
  const response = await fetch("/api/nexus/time-blocks", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Agenda-Owner": String(owner) },
    body: JSON.stringify(body),
  });
  if (response.status === 404 && (await response.clone().json()).disabled) return null;
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

export function usePersonalTimeBlocks(owner: number | undefined, start: string, end: string) {
  return useQuery<{ blocks: Block[]; canCreate: boolean } | null>({
    queryKey: ["agenda-blocks", owner, start, end],
    enabled: !!owner,
    retry: false,
    queryFn: async () => request(owner!, { action: "list", start, end }),
  });
}

const format = "YYYY-MM-DDTHH:mm";
export function TimeBlockEditor({
  owner,
  initial,
  timezone,
  close,
  onSaved,
}: {
  owner: number;
  initial: Date | Block;
  timezone: string;
  close: () => void;
  /** Chamado depois de criar ou editar, não ao apagar */
  onSaved?: () => void;
}) {
  const { t } = useLocale();
  const queryClient = useQueryClient();
  const block = initial instanceof Date ? null : initial;
  const from = dayjs(block ? block.start : (initial as Date)).tz(timezone);
  const to = block ? dayjs(block.end).tz(timezone) : from.add(1, "hour").tz(timezone);
  const [start, setStart] = useState(from.format(format));
  const [end, setEnd] = useState(to.format(format));
  const [title, setTitle] = useState(block?.title ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);

  async function submit(remove: boolean) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const key = block ? { id: block.id, version: block.version } : {};
      const a = start === from.format(format) ? from : dayjs.tz(start, timezone);
      const b = end === to.format(format) ? to : dayjs.tz(end, timezone);
      if (
        !remove &&
        (a.format(format) !== start ||
          b.format(format) !== end ||
          !b.isAfter(a) ||
          b.diff(a, "hour", true) > 1080)
      ) {
        setError(t("agenda_block_dates"));
        return;
      }
      const result = await request(
        owner,
        remove
          ? { action: "remove", ...key }
          : {
              action: block ? "edit" : "create",
              ...key,
              title: title.trim() || t("agenda_block_title"),
              start: a.toISOString(),
              end: b.toISOString(),
            }
      );
      if (!result) throw new Error("disabled");
      if (!remove) onSaved?.();
      close();
    } catch (e) {
      setError(t(e instanceof Error && e.message === "409" ? "agenda_block_conflict" : "agenda_block_error"));
    } finally {
      setSaving(false);
      void queryClient.invalidateQueries({ queryKey: ["agenda-blocks", owner] });
    }
  }
  const field = "border-default bg-default text-emphasis mt-1 h-10 w-full rounded-lg border px-3 text-sm";
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !saving) close();
      }}>
      <SheetContent className="overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{t("agenda_block_title")}</SheetTitle>
        </SheetHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!confirm) void submit(false);
          }}>
          <SheetBody className="flex flex-col gap-4 text-sm">
            <p className="text-subtle">
              {t("agenda_block_scope")} · {timezone}
            </p>
            <label>
              {t("title")}
              <input
                disabled={saving || confirm}
                className={field}
                maxLength={160}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t("agenda_block_title")}
              />
            </label>
            <label>
              {t("start_time")}
              <input
                disabled={saving || confirm}
                className={field}
                type="datetime-local"
                required
                value={start}
                onChange={(e) => setStart(e.target.value)}
              />
            </label>
            <label>
              {t("end_time")}
              <input
                disabled={saving || confirm}
                className={field}
                type="datetime-local"
                required
                value={end}
                onChange={(e) => setEnd(e.target.value)}
              />
            </label>
            {confirm && <p>{t("agenda_block_confirm")}</p>}
            {error && (
              <p role="alert" className="text-red-600">
                {error}
              </p>
            )}
          </SheetBody>
          <SheetFooter className="flex flex-wrap gap-2">
            {block && !confirm && (
              <Button type="button" color="destructive" disabled={saving} onClick={() => setConfirm(true)}>
                {t("delete")}
              </Button>
            )}
            <Button
              type="button"
              color="secondary"
              disabled={saving}
              onClick={() => (confirm ? setConfirm(false) : close())}>
              {t("cancel")}
            </Button>
            {confirm ? (
              <Button
                key="remove"
                type="button"
                color="destructive"
                disabled={saving}
                onClick={() => void submit(true)}>
                {t("delete")}
              </Button>
            ) : (
              <Button key="save" type="submit" disabled={saving}>
                {t("save")}
              </Button>
            )}
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
