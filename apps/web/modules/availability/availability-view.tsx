"use client";

import type { BulkUpdatParams } from "@calcom/features/eventtypes/components/BulkEditDefaultForEventsModal";
import { BulkEditDefaultForEventsModal } from "@calcom/features/eventtypes/components/BulkEditDefaultForEventsModal";
import { ScheduleListItem } from "@calcom/features/schedules/components/ScheduleListItem";
import { useCopy } from "@calcom/lib/hooks/useCopy";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { HttpError } from "@calcom/lib/http-error";
import type { RouterOutputs } from "@calcom/trpc/react";
import { trpc } from "@calcom/trpc/react";
import useMeQuery from "@calcom/trpc/react/hooks/useMeQuery";
import { Button } from "@calcom/ui/components/button";
import { EmptyScreen } from "@calcom/ui/components/empty-screen";
import { showToast } from "@calcom/ui/components/toast";
import { DefaultAvailabilitySchedule } from "@calcom/web/modules/availability/[schedule]/schedule-view";
import { NewScheduleButton } from "@calcom/web/modules/schedules/components/NewScheduleButton";
import { useNexusShell, useNexusTheme, useSchedulePreview } from "@calcom/web/modules/shell/NexusShell";
import { useAutoAnimate } from "@formkit/auto-animate/react";
import { revalidateAvailabilityList } from "app/(use-page-wrapper)/(main-nav)/availability/actions";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";

type AvailabilityListProps = {
  availabilities: RouterOutputs["viewer"]["availability"]["list"];
};
export function AvailabilityList({ availabilities }: AvailabilityListProps) {
  const { t } = useLocale();
  const nexus = useNexusShell();
  const theme = useNexusTheme();
  const search = useSearchParams();
  const preview = useSchedulePreview();
  const hasSchedules = availabilities.schedules.length > 0;
  const [selectedId, setSelectedId] = useState<number>();
  const selected = availabilities.schedules.find(({ id }) => id === selectedId)
    ?? availabilities.schedules.find((item) => item.isDefault)
    ?? availabilities.schedules[0];
  useEffect(() => {
    if (!preview) return;
    preview.current = availabilities.schedules.length
      ? {
          savedAt: Date.now(),
          content: (
            <section className="text-default p-4" aria-busy="true">
              <p className="text-subtle mb-3 text-sm" role="status">
                {t("loading")}
              </p>
              <ul className="divide-subtle border-subtle divide-y rounded-md border">
                {availabilities.schedules.map(({ id, name, timeZone }) => (
                  <li key={id} className="p-4">
                    <div className="break-words font-medium">{name}</div>
                    <div className="text-subtle text-sm">{timeZone}</div>
                  </li>
                ))}
              </ul>
            </section>
          ),
        }
      : null;
  }, [preview, availabilities, t]);

  if (!nexus) return <ScheduleList availabilities={availabilities} />;

  const showSchedules = search?.get("view") === "schedules";
  const shell = `shell=nexus&theme=${theme ?? "light"}`;
  return (
    <>
      <nav aria-label={t("availability")} className="nexus-schedules mb-4 flex flex-wrap items-center gap-2">
        {!showSchedules && availabilities.schedules.length > 1 && (
          <select
            aria-label={t("availability")}
            className="border-default bg-default h-9 max-w-full rounded-lg border px-2 text-sm"
            value={selected?.id}
            onChange={(event) => setSelectedId(Number(event.target.value))}>
            {availabilities.schedules.map(({ id, name }) => (
              <option key={id} value={id}>{name}</option>
            ))}
          </select>
        )}
        {hasSchedules && (
          <Button
            href={`/availability?${shell}${showSchedules ? "" : "&view=schedules"}`}
            color="secondary"
            size="sm">
            {t(showSchedules ? "availability" : "manage_availability_schedules")}
          </Button>
        )}
        <Button href={`/settings/my-account/general?${shell}`} color="secondary" size="sm">
          {t("my_settings")}
        </Button>
      </nav>
      {hasSchedules && !showSchedules ? (
        <DefaultAvailabilitySchedule key={selected?.id} scheduleId={selected?.id} />
      ) : (
        <ScheduleList availabilities={availabilities} />
      )}
    </>
  );
}

function ScheduleList({ availabilities }: AvailabilityListProps) {
  const { t } = useLocale();
  const nexus = useNexusShell();
  const { copyToClipboard } = useCopy();
  const [bulkUpdateModal, setBulkUpdateModal] = useState(false);
  const utils = trpc.useUtils();
  const router = useRouter();
  const { data: user, refetch: refetchMe } = useMeQuery();

  const deleteMutation = trpc.viewer.availability.schedule.delete.useMutation({
    onMutate: async ({ scheduleId }) => {
      await utils.viewer.availability.list.cancel();
      const previousValue = utils.viewer.availability.list.getData();
      if (previousValue) {
        const filteredValue = previousValue.schedules.filter(({ id }) => id !== scheduleId);
        utils.viewer.availability.list.setData(undefined, { ...previousValue, schedules: filteredValue });
      }

      return { previousValue };
    },

    onError: (err, variables, context) => {
      if (context?.previousValue) {
        utils.viewer.availability.list.setData(undefined, context.previousValue);
      }
      if (err instanceof HttpError) {
        const message = `${err.statusCode}: ${err.message}`;
        showToast(message, "error");
      } else {
        showToast(t("something_went_wrong"), "error");
      }
    },
    onSettled: () => {
      utils.viewer.availability.list.invalidate();
    },
    onSuccess: async () => {
      await Promise.allSettled([
        revalidateAvailabilityList(),
        refetchMe(),
        utils.viewer.availability.schedule.get.invalidate({}, { exact: true }),
        utils.viewer.availability.schedule.personalCalendars.invalidate(),
      ]);
      showToast(t("schedule_deleted_successfully"), "success");
    },
  });

  const updateMutation = trpc.viewer.availability.schedule.update.useMutation({
    onSuccess: async ({ schedule }) => {
      await Promise.allSettled([
        revalidateAvailabilityList(),
        utils.viewer.availability.list.invalidate(),
        refetchMe(),
        utils.viewer.availability.schedule.get.invalidate({}, { exact: true }),
        utils.viewer.availability.schedule.personalCalendars.invalidate(),
      ]);
      showToast(
        t("availability_updated_successfully", {
          scheduleName: schedule.name,
        }),
        "success"
      );
      setBulkUpdateModal(true);
    },
    onError: (err) => {
      if (err instanceof HttpError) {
        const message = `${err.statusCode}: ${err.message}`;
        showToast(message, "error");
      } else {
        showToast(t("something_went_wrong"), "error");
      }
    },
  });

  const bulkUpdateDefaultAvailabilityMutation =
    trpc.viewer.availability.schedule.bulkUpdateToDefaultAvailability.useMutation();

  const { data: eventTypesQueryData, isFetching: isEventTypesFetching } =
    trpc.viewer.eventTypes.bulkEventFetch.useQuery();

  const bulkUpdateFunction = ({ eventTypeIds, callback }: BulkUpdatParams) => {
    bulkUpdateDefaultAvailabilityMutation.mutate(
      {
        eventTypeIds,
      },
      {
        onSuccess: async () => {
          await Promise.allSettled([
            revalidateAvailabilityList(),
            utils.viewer.availability.list.invalidate(),
            utils.viewer.availability.schedule.personalCalendars.invalidate(),
          ]);
          showToast(t("bulk_updated_schedule_successfully"), "success");
          callback();
        },
        onError: () => {
          showToast(t("something_went_wrong"), "error");
        },
      }
    );
  };

  const handleBulkEditDialogToggle = () => {
    utils.viewer.apps.getUsersDefaultConferencingApp.invalidate();
  };

  const duplicateMutation = trpc.viewer.availability.schedule.duplicate.useMutation({
    onSuccess: async ({ schedule }) => {
      await Promise.allSettled([revalidateAvailabilityList(), utils.viewer.availability.list.invalidate()]);
      router.push(`/availability/${schedule.id}`);
      showToast(t("schedule_created_successfully", { scheduleName: schedule.name }), "success");
    },
    onError: (err) => {
      if (err instanceof HttpError) {
        showToast(`${err.statusCode}: ${err.message}`, "error");
        return;
      }
      showToast(t("something_went_wrong"), "error");
    },
  });

  // Adds smooth delete button - item fades and old item slides into place

  const [animationParentRef] = useAutoAnimate<HTMLUListElement>();

  return (
    <>
      {availabilities.schedules.length === 0 ? (
        <div className="flex justify-center">
          <EmptyScreen
            Icon="clock"
            headline={t("new_schedule_heading")}
            description={t("new_schedule_description")}
            className="w-full"
            buttonRaw={<NewScheduleButton />}
          />
        </div>
      ) : (
        <>
          <div className="border-subtle bg-default overflow-hidden rounded-md border">
            <ul className="divide-subtle divide-y" data-testid="schedules" ref={animationParentRef}>
              {availabilities.schedules.map((schedule) => {
                const item = (
                  <ScheduleListItem
                    redirectUrl={`/availability/${schedule.id}`}
                    displayOptions={{
                      hour12: user?.timeFormat ? user.timeFormat === 12 : undefined,
                      timeZone: user?.timeZone,
                      weekStart: user?.weekStart || "Sunday",
                    }}
                    key={schedule.id}
                    schedule={schedule}
                    isDeletable={availabilities.schedules.length !== 1}
                    updateDefault={(input) =>
                      updateMutation.mutate({
                        ...input,
                        expectedDefaultId:
                          availabilities.schedules.find((item) => item.isDefault)?.id ?? null,
                      })
                    }
                    deleteFunction={deleteMutation.mutate}
                    duplicateFunction={duplicateMutation.mutate}
                  />
                );
                if (!nexus) return item;
                return (
                  <li key={schedule.id} className="flex min-w-0 flex-wrap items-center sm:flex-nowrap">
                    <ul role="presentation" className="min-w-0 grow">
                      {item}
                    </ul>
                    <div className="flex shrink-0 items-center gap-2 px-3 pb-3 sm:px-4 sm:pb-0">
                      <span className="text-subtle text-xs tabular-nums">ID {schedule.id}</span>
                      <Button
                        type="button"
                        variant="icon"
                        color="secondary"
                        size="sm"
                        StartIcon="copy"
                        title="Copiar ID"
                        aria-label={`Copiar ID de ${schedule.name}`}
                        onClick={() =>
                          copyToClipboard(String(schedule.id), {
                            onSuccess: () => showToast(t("copied"), "success"),
                            onFailure: () => showToast(t("error_copying_to_clipboard"), "error"),
                          })
                        }
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          </div>
          <div className="text-default mb-16 mt-4 block text-center text-sm">
            {t("temporarily_out_of_office")}{" "}
            <Link href="settings/my-account/out-of-office" className="underline">
              {t("add_a_redirect")}
            </Link>
          </div>
          {bulkUpdateModal && (
            <BulkEditDefaultForEventsModal
              isPending={bulkUpdateDefaultAvailabilityMutation.isPending}
              open={bulkUpdateModal}
              setOpen={setBulkUpdateModal}
              bulkUpdateFunction={bulkUpdateFunction}
              description={t("default_schedules_bulk_description")}
              eventTypes={eventTypesQueryData?.eventTypes}
              isEventTypesFetching={isEventTypesFetching}
              handleBulkEditDialogToggle={handleBulkEditDialogToggle}
            />
          )}
        </>
      )}
    </>
  );
}

export const AvailabilityCTA = ({ hasSchedules = false }: { hasSchedules?: boolean }) => {
  const nexus = useNexusShell();
  const search = useSearchParams();
  if (nexus && hasSchedules && search?.get("view") !== "schedules") return null;

  return (
    <div className="flex items-center gap-2">
      <NewScheduleButton />
    </div>
  );
};
