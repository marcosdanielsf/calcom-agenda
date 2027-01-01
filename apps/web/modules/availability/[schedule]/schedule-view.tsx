"use client";

import { AvailabilitySettings } from "@calcom/atoms/availability/AvailabilitySettings";
import type { BulkUpdatParams } from "@calcom/features/eventtypes/components/BulkEditDefaultForEventsModal";
import { withErrorFromUnknown } from "@calcom/lib/getClientErrorFromUnknown";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import type { RouterOutputs } from "@calcom/trpc/react";
import { trpc } from "@calcom/trpc/react";
import useMeQuery from "@calcom/trpc/react/hooks/useMeQuery";
import { Button } from "@calcom/ui/components/button";
import { SkeletonContainer, SkeletonText } from "@calcom/ui/components/skeleton";
import { showToast } from "@calcom/ui/components/toast";
import { useNexusShell, useNexusTheme } from "@calcom/web/modules/shell/NexusShell";
import { revalidateAvailabilityList } from "app/(use-page-wrapper)/(main-nav)/availability/actions";
import { revalidateSchedulePage } from "app/(use-page-wrapper)/availability/[schedule]/actions";
import { useRouter, useSearchParams } from "next/navigation";
import { useState } from "react";

type PageProps = {
  scheduleData: RouterOutputs["viewer"]["availability"]["schedule"]["get"];
  travelSchedulesData: RouterOutputs["viewer"]["travelSchedules"]["get"];
};

export function DefaultAvailabilitySchedule({ scheduleId }: { scheduleId?: number } = {}) {
  const { t } = useLocale();
  const router = useRouter();
  const schedule = trpc.viewer.availability.schedule.get.useQuery({ scheduleId });
  const travelSchedules = trpc.viewer.travelSchedules.get.useQuery();

  if (schedule.data && !schedule.data.isManaged && travelSchedules.data !== undefined) {
    return (
      <AvailabilitySettingsWebWrapper
        key={schedule.data.id}
        scheduleData={schedule.data}
        travelSchedulesData={travelSchedules.data}
      />
    );
  }

  if (schedule.isError || travelSchedules.isError || schedule.data?.isManaged || schedule.data === null) {
    return (
      <div className="rounded-md border border-subtle p-4">
        <p className="mb-2 text-default text-sm" role="alert">
          {t("something_went_wrong")}
        </p>
        <Button
          type="button"
          color="secondary"
          size="sm"
          onClick={() => {
            router.refresh();
            void schedule.refetch();
            void travelSchedules.refetch();
          }}>
          {t("try_again")}
        </Button>
      </div>
    );
  }

  return (
    <SkeletonContainer>
      <div aria-busy="true" className="space-y-4 rounded-md border border-subtle p-4">
        <SkeletonText className="h-6 w-1/3" />
        <SkeletonText className="h-48 w-full" />
        <SkeletonText className="h-6 w-1/4" />
      </div>
    </SkeletonContainer>
  );
}

function PersonalCalendars({ scheduleId, isDefault }: { scheduleId: number; isDefault: boolean }) {
  const utils = trpc.useUtils();
  const calendars = trpc.viewer.availability.schedule.personalCalendars.useQuery();
  const save = trpc.viewer.availability.schedule.bulkUpdateToDefaultAvailability.useMutation({
    onSuccess: async () => {
      await Promise.all([
        calendars.refetch(),
        utils.viewer.eventTypes.invalidate(),
        utils.viewer.availability.list.invalidate(),
      ]);
      showToast("Vínculo salvo", "success");
    },
    onError: () => {
      void calendars.refetch();
      showToast("Não foi possível salvar. Confira os calendários e tente novamente.", "error");
    },
  });
  if (calendars.isError)
    return (
      <button type="button" onClick={() => calendars.refetch()}>
        Tentar carregar calendários novamente
      </button>
    );
  if (!calendars.data)
    return <div aria-busy="true" className="bg-muted mb-4 h-10 animate-pulse rounded-md" />;
  const count = calendars.data.filter(
    (c) => c.scheduleId === scheduleId || (isDefault && c.scheduleId === null)
  ).length;
  return (
    <details className="border-subtle text-default mb-4 rounded-md border p-3 text-sm">
      <summary className="cursor-pointer font-medium">
        Ativo em {count} {count === 1 ? "calendário pessoal" : "calendários pessoais"}
      </summary>
      <p className="text-subtle my-2">
        Cada alteração vale imediatamente. Sem vínculo específico, o calendário usa a programação padrão.
      </p>
      {!calendars.data.length && (
        <a className="underline" href="/event-types">
          Criar calendário
        </a>
      )}
      {calendars.data.map((calendar) => {
        const linked = calendar.scheduleId === scheduleId;
        const inherited = isDefault && calendar.scheduleId === null;
        return (
          <div
            key={calendar.id}
            className="border-subtle flex flex-wrap items-center justify-between gap-2 border-t py-2">
            <span className="break-words">
              {calendar.title}
              {inherited ? " · Padrão" : ""}
            </span>
            {!inherited && (
              <button
                type="button"
                className="border-subtle rounded-md border px-3 py-1 disabled:opacity-50"
                disabled={save.isPending || calendars.isFetching}
                onClick={() =>
                  save.mutate({
                    eventTypeIds: [calendar.id],
                    selectedDefaultScheduleId: scheduleId,
                    previousScheduleId: calendar.scheduleId,
                    useAccountDefault: linked,
                  })
                }>
                {linked ? "Usar padrão" : "Aplicar esta programação"}
              </button>
            )}
          </div>
        );
      })}
    </details>
  );
}

export const AvailabilitySettingsWebWrapper = ({
  scheduleData: schedule,
  travelSchedulesData: travelSchedules,
}: PageProps) => {
  const nexus = useNexusShell();
  const theme = useNexusTheme();
  const searchParams = useSearchParams();
  const { t } = useLocale();
  const router = useRouter();
  const utils = trpc.useUtils();
  const me = useMeQuery();
  const fromEventType = searchParams?.get("fromEventType");
  const scheduleList = nexus
    ? `/availability?view=schedules&shell=nexus&theme=${theme ?? "light"}`
    : "/availability";
  const scheduleId = schedule.id;
  const [version, setVersion] = useState(schedule.version);
  const { timeFormat } = me.data || { timeFormat: null };
  const [isBulkUpdateModalOpen, setIsBulkUpdateModalOpen] = useState(false);
  const bulkUpdateDefaultAvailabilityMutation =
    trpc.viewer.availability.schedule.bulkUpdateToDefaultAvailability.useMutation();

  const { data: eventTypesQueryData, isFetching: isEventTypesFetching } =
    trpc.viewer.eventTypes.bulkEventFetch.useQuery(undefined, { enabled: !nexus });

  const bulkUpdateFunction = ({ eventTypeIds, callback }: BulkUpdatParams) => {
    bulkUpdateDefaultAvailabilityMutation.mutate(
      {
        eventTypeIds,
        selectedDefaultScheduleId: scheduleId,
      },
      {
        onSuccess: () => {
          utils.viewer.availability.list.invalidate();
          utils.viewer.availability.schedule.personalCalendars.invalidate();
          utils.viewer.eventTypes.invalidate();
          revalidateAvailabilityList();
          callback();
          showToast(t("success"), "success");
        },
        onError: () =>
          showToast(
            "Não foi possível vincular os calendários. Atualize a página e tente novamente.",
            "error"
          ),
      }
    );
  };

  const handleBulkEditDialogToggle = () => {
    utils.viewer.apps.getUsersDefaultConferencingApp.invalidate();
  };

  const isDefaultSchedule = me.data?.defaultScheduleId === scheduleId;

  const updateMutation = trpc.viewer.availability.schedule.update.useMutation({
    onSuccess: async ({ prevDefaultId, currentDefaultId, ...data }) => {
      setVersion(data.version);
      if (prevDefaultId && currentDefaultId) {
        // check weather the default schedule has been changed by comparing  previous default schedule id and current default schedule id.
        if (prevDefaultId !== currentDefaultId) {
          // if not equal, invalidate previous default schedule id and refetch previous default schedule id.
          utils.viewer.availability.schedule.get.invalidate({ scheduleId: prevDefaultId });
          utils.viewer.availability.schedule.get.refetch({ scheduleId: prevDefaultId });
        }
      }
      utils.viewer.availability.schedule.get.invalidate({ scheduleId: data.schedule.id });
      void utils.viewer.availability.schedule.get.invalidate({}, { exact: true });
      revalidateSchedulePage(scheduleId);
      void me.refetch();
      void utils.viewer.availability.schedule.personalCalendars.invalidate();
      if (currentDefaultId === scheduleId && prevDefaultId !== currentDefaultId && !nexus)
        setIsBulkUpdateModalOpen(true);
      utils.viewer.availability.list.invalidate();
      revalidateAvailabilityList();
      showToast(
        t("availability_updated_successfully", {
          scheduleName: data.schedule.name,
        }),
        "success"
      );
    },
    onError: (error) =>
      showToast(
        error.data?.httpStatus === 409
          ? "Esta programação mudou em outra sessão. Atualize a página antes de editar."
          : "Não foi possível salvar a programação. Revise os horários e tente novamente.",
        "error"
      ),
  });

  const deleteMutation = trpc.viewer.availability.schedule.delete.useMutation({
    onError: withErrorFromUnknown((err) => {
      showToast(err.message, "error");
    }),
    onSettled: () => {
      utils.viewer.availability.list.invalidate();
    },
    onSuccess: async () => {
      showToast(t("schedule_deleted_successfully"), "success");
      await Promise.allSettled([
        revalidateAvailabilityList(),
        me.refetch(),
        utils.viewer.availability.schedule.get.invalidate({}, { exact: true }),
        utils.viewer.availability.schedule.personalCalendars.invalidate(),
      ]);
      router.push(scheduleList);
    },
  });

  return (
    <AvailabilitySettings
      schedule={schedule}
      allowSetToDefault={!schedule.isManaged && !!me.data}
      calendarAssignments={
        nexus && !schedule.isManaged ? (
          <PersonalCalendars
            scheduleId={scheduleId}
            isDefault={me.data ? isDefaultSchedule : schedule.isDefault}
          />
        ) : null
      }
      travelSchedules={isDefaultSchedule ? travelSchedules || [] : []}
      isDeleting={deleteMutation.isPending}
      isLoading={false}
      isSaving={updateMutation.isPending}
      enableOverrides={true}
      timeFormat={timeFormat}
      weekStart={me.data?.weekStart || "Sunday"}
      backPath={fromEventType ? true : scheduleList}
      handleDelete={() => {
        scheduleId && deleteMutation.mutate({ scheduleId });
      }}
      handleSubmit={async ({ dateOverrides, isDefault, ...values }) => {
        if (!values.name.trim()) {
          showToast(t("schedule_name_cannot_be_empty"), "error");
          return;
        }
        if (scheduleId) {
          try {
            await updateMutation.mutateAsync({
              scheduleId,
              expectedVersion: version,
              dateOverrides: dateOverrides.flatMap((override) => override.ranges),
              ...values,
              ...(isDefault &&
                !schedule.isDefault && { isDefault: true, expectedDefaultId: me.data?.defaultScheduleId }),
            });
          } catch {
            // The mutation's onError displays the failure for form and auto-save callers.
          }
        }
      }}
      bulkUpdateModalProps={{
        isOpen: isBulkUpdateModalOpen,
        openOnToggle: false,
        setIsOpen: setIsBulkUpdateModalOpen,
        save: bulkUpdateFunction,
        isSaving: bulkUpdateDefaultAvailabilityMutation.isPending,
        eventTypes: eventTypesQueryData?.eventTypes,
        isEventTypesFetching,
        handleBulkEditDialogToggle: handleBulkEditDialogToggle,
      }}
    />
  );
};
