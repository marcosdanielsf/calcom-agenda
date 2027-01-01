"use client";

import SettingsHeader from "@calcom/features/settings/appDir/SettingsHeader";
import SectionBottomActions from "@calcom/features/settings/SectionBottomActions";
import { formatLocalizedDateTime } from "@calcom/lib/dayjs";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { localeOptions } from "@calcom/lib/i18n";
import { nameOfDay } from "@calcom/lib/weekday";
import type { RouterOutputs } from "@calcom/trpc/react";
import { trpc } from "@calcom/trpc/react";
import classNames from "@calcom/ui/classNames";
import { Button } from "@calcom/ui/components/button";
import { Form, Label, Select, SettingsToggle } from "@calcom/ui/components/form";
import { Icon } from "@calcom/ui/components/icon";
import { showToast } from "@calcom/ui/components/toast";
import { revalidateTravelSchedules } from "@calcom/web/app/cache/travelSchedule";
import { useNexusShell } from "@calcom/web/modules/shell/NexusShell";
import { TimezoneSelect } from "@calcom/web/modules/timezone/components/TimezoneSelect";
import TravelScheduleModal from "@components/settings/TravelScheduleModal";
import { revalidateSettingsGeneral } from "app/(use-page-wrapper)/settings/(settings-layout)/my-account/general/actions";
import { useSession } from "next-auth/react";
import { useMemo, useState } from "react";
import { Controller, useForm } from "react-hook-form";

export type FormValues = {
  locale: {
    value: string;
    label: string;
  };
  timeZone: string;
  timeFormat: {
    value: number;
    label: string | number;
  };
  weekStart: {
    value: string;
    label: string;
  };
  travelSchedules: {
    id?: number;
    startDate: Date;
    endDate?: Date;
    timeZone: string;
  }[];
};

interface GeneralViewProps {
  user: RouterOutputs["viewer"]["me"]["get"];
  travelSchedules: RouterOutputs["viewer"]["travelSchedules"]["get"];
}

const GeneralView = ({ user, travelSchedules }: GeneralViewProps) => {
  const nexus = useNexusShell();
  const conference = trpc.viewer.apps.getUsersDefaultConferencingApp.useQuery(undefined, { enabled: nexus });
  const meetings = trpc.viewer.apps.integrations.useQuery(
    { appId: "google-meet", onlyInstalled: true, includeTeamInstalledApps: false },
    { enabled: nexus }
  );
  const meetEnabled = !!meetings.data?.items.some(app =>
    app.slug === "google-meet" && app.userCredentialIds.some(id => !app.invalidCredentialIds.includes(id))
  );
  const meetDefault = conference.data?.appSlug === "google-meet";
  const [chooseMeet, setChooseMeet] = useState(false);
  const setDefault = trpc.viewer.apps.updateUserDefaultConferencingApp.useMutation();
  const changeConference = nexus && meetEnabled && chooseMeet && !meetDefault && conference.isSuccess;
  const localeProp = user.locale ?? "en";
  const utils = trpc.useContext();
  const {
    t,
    i18n: { language },
  } = useLocale();
  const { update } = useSession();
  const [isUpdateBtnLoading, setIsUpdateBtnLoading] = useState<boolean>(false);
  const [isTZScheduleOpen, setIsTZScheduleOpen] = useState<boolean>(false);

  const mutation = trpc.viewer.me.updateProfile.useMutation({
    onSuccess: async (res, variables) => {
      await utils.viewer.me.invalidate();
      revalidateSettingsGeneral();
      revalidateTravelSchedules();
      if (
        "timeZone" in variables ||
        "locale" in variables ||
        "timeFormat" in variables ||
        "weekStart" in variables ||
        "travelSchedules" in variables
      ) {
        reset(getValues());
      }
      showToast(t("settings_updated_successfully"), "success");
      await update(res);

      if (res.locale) {
        window.calNewLocale = res.locale;
        document.cookie = `calNewLocale=${res.locale}; path=/`;
      }
    },
    onError: (_, variables) => {
      if ("allowDynamicBooking" in variables) setIsAllowDynamicBookingChecked(!!user.allowDynamicBooking);
      if ("allowSEOIndexing" in variables) setIsAllowSEOIndexingChecked(!!user.allowSEOIndexing);
      if ("receiveMonthlyDigestEmail" in variables)
        setIsReceiveMonthlyDigestEmailChecked(!!user.receiveMonthlyDigestEmail);
      if ("requiresBookerEmailVerification" in variables)
        setIsRequireBookerEmailVerificationChecked(!!user.requiresBookerEmailVerification);
      showToast(t("error_updating_settings"), "error");
    },
    onSettled: async () => {
      await utils.viewer.me.invalidate();
      revalidateSettingsGeneral();
      revalidateTravelSchedules();
      setIsUpdateBtnLoading(false);
    },
  });

  const timeFormatOptions = [
    { value: 12, label: t("12_hour") },
    { value: 24, label: t("24_hour") },
  ];

  const weekStartOptions = useMemo(
    () => [
      { value: "Sunday", label: nameOfDay(language || localeProp, 0) },
      { value: "Monday", label: nameOfDay(language || localeProp, 1) },
      { value: "Tuesday", label: nameOfDay(language || localeProp, 2) },
      { value: "Wednesday", label: nameOfDay(language || localeProp, 3) },
      { value: "Thursday", label: nameOfDay(language || localeProp, 4) },
      { value: "Friday", label: nameOfDay(language || localeProp, 5) },
      { value: "Saturday", label: nameOfDay(language || localeProp, 6) },
    ],
    [language, localeProp]
  );

  const formMethods = useForm<FormValues>({
    defaultValues: {
      locale: {
        value: localeProp || "",
        label: localeOptions.find((option) => option.value === localeProp)?.label || "",
      },
      timeZone: user.timeZone || "",
      timeFormat: {
        value: user.timeFormat || 12,
        label: timeFormatOptions.find((option) => option.value === user.timeFormat)?.label || 12,
      },
      weekStart: {
        value: user.weekStart,
        label: weekStartOptions.find((option) => option.value === user.weekStart)?.label || "",
      },
      travelSchedules:
        travelSchedules.map((schedule) => {
          return {
            id: schedule.id,
            startDate: schedule.startDate,
            endDate: schedule.endDate ?? undefined,
            timeZone: schedule.timeZone,
          };
        }) || [],
    },
  });
  const {
    formState: { isDirty, isSubmitting },
    reset,
    getValues,
  } = formMethods;
  const isDisabled = isSubmitting || isUpdateBtnLoading || (!isDirty && !changeConference);

  const [isAllowDynamicBookingChecked, setIsAllowDynamicBookingChecked] = useState(
    !!user.allowDynamicBooking
  );
  const [isAllowSEOIndexingChecked, setIsAllowSEOIndexingChecked] = useState(
    user.organizationSettings?.allowSEOIndexing === false
      ? !!user.organizationSettings?.allowSEOIndexing
      : !!user.allowSEOIndexing
  );
  const [isReceiveMonthlyDigestEmailChecked, setIsReceiveMonthlyDigestEmailChecked] = useState(
    !!user.receiveMonthlyDigestEmail
  );
  const [isRequireBookerEmailVerificationChecked, setIsRequireBookerEmailVerificationChecked] = useState(
    !!user.requiresBookerEmailVerification
  );

  const watchedTzSchedules = formMethods.watch("travelSchedules");

  return (
    <SettingsHeader
      title={t(nexus ? "agenda_user_prefs" : "general")}
      description={t(nexus ? "agenda_user_prefs_hint" : "general_description")}
      borderInShellHeader={true}>
      <div>
        <Form
          form={formMethods}
          handleSubmit={async (values) => {
            if (isDisabled) return;
            if (changeConference) {
              try {
                await setDefault.mutateAsync({ appSlug: "google-meet" });
                await utils.viewer.apps.getUsersDefaultConferencingApp.invalidate();
                setChooseMeet(false);
                if (!isDirty) {
                  showToast(t("settings_updated_successfully"), "success");
                  return;
                }
              } catch {
                showToast(t("error_updating_settings"), "error");
                return;
              }
            }
            setIsUpdateBtnLoading(true);
            mutation.mutate({
              ...values,
              locale: values.locale.value,
              timeFormat: values.timeFormat.value,
              weekStart: values.weekStart.value,
            });
          }}>
          <div className="border-subtle border-x border-y-0 px-4 py-8 sm:px-6">
            {nexus && (
              <div className="nexus-general-row">
                <strong>{t("agenda_schedule_options")}</strong>
                <div>
                  <Label htmlFor="meeting-preference">{t("agenda_meeting_place")}</Label>
                  {conference.isError || meetings.isError ? (
                    <Button type="button" color="secondary" onClick={() => {
                      void conference.refetch();
                      void meetings.refetch();
                    }}>{t("retry")}</Button>
                  ) : conference.isPending || meetings.isPending ? (
                    <div aria-busy="true" className="bg-muted h-9 animate-pulse rounded-md" />
                  ) : meetEnabled ? (
                    <select id="meeting-preference" value={meetDefault || chooseMeet ? "meet" : "current"}
                      disabled={meetDefault || setDefault.isPending} onChange={e => setChooseMeet(e.target.value === "meet")}>
                      {!meetDefault && <option value="current">{t("agenda_keep_location")}</option>}
                      <option value="meet">Google Meet</option>
                    </select>
                  ) : <p className="text-subtle text-sm">{t("agenda_meet_connection")}</p>}
                </div>
              </div>
            )}
            <Controller
              name="locale"
              render={({ field: { value, onChange } }) => (
                <>
                  <Label className="text-emphasis">
                    <>{t("language")}</>
                  </Label>
                  <Select<{ label: string; value: string }>
                    className="capitalize"
                    options={localeOptions}
                    value={value}
                    onChange={onChange}
                    data-testid="locale-select"
                  />
                </>
              )}
            />
            <Controller
              name="timeZone"
              control={formMethods.control}
              render={({ field: { value } }) => (
                <>
                  <Label className="text-emphasis mt-6">
                    <>{t("timezone")}</>
                  </Label>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                    <div className="w-full sm:w-1/2">
                      <TimezoneSelect
                        id="timezone"
                        value={value}
                        onChange={(event) => {
                          if (event)
                            formMethods.setValue("timeZone", event.value, {
                              shouldDirty: true,
                            });
                        }}
                      />
                    </div>
                    {!watchedTzSchedules.length && (
                      <Button
                        className="w-full sm:w-1/2"
                        color="secondary"
                        StartIcon="calendar"
                        onClick={() => setIsTZScheduleOpen(true)}>
                        {t("schedule_timezone_change")}
                      </Button>
                    )}
                  </div>
                </>
              )}
            />
            {watchedTzSchedules.length > 0 && (
              <div className="bg-cal-muted border-subtle mt-2 rounded-md border p-4">
                <Label>{t("travel_schedule")}</Label>
                <div className="border-subtle bg-default mt-4 rounded-md border text-sm">
                  {watchedTzSchedules.map((schedule, index) => {
                    return (
                      <div
                        className={classNames(
                          "flex items-center p-4",
                          index !== 0 ? "border-subtle border-t" : ""
                        )}
                        key={index}>
                        <div>
                          <div className="text-emphasis font-semibold">{`${formatLocalizedDateTime(
                            schedule.startDate,
                            { day: "numeric", month: "long" },
                            language
                          )} ${
                            schedule.endDate
                              ? `- ${formatLocalizedDateTime(
                                  schedule.endDate,
                                  { day: "numeric", month: "long" },
                                  language
                                )}`
                              : ``
                          }`}</div>
                          <div className="text-subtle">{schedule.timeZone.replace(/_/g, " ")}</div>
                        </div>
                        <Button
                          color="destructive"
                          className="ml-auto"
                          variant="icon"
                          StartIcon="trash-2"
                          onClick={() => {
                            const updatedSchedules = watchedTzSchedules.filter(
                              (s, filterIndex) => filterIndex !== index
                            );
                            formMethods.setValue("travelSchedules", updatedSchedules, { shouldDirty: true });
                          }}
                        />
                      </div>
                    );
                  })}
                </div>
                <Button
                  StartIcon="plus"
                  color="secondary"
                  className="mt-4"
                  onClick={() => setIsTZScheduleOpen(true)}>
                  {t("add")}
                </Button>
              </div>
            )}

            <Controller
              name="timeFormat"
              control={formMethods.control}
              render={({ field: { value } }) => (
                <>
                  <Label className="text-emphasis mt-6">
                    <>{t("time_format")}</>
                  </Label>
                  <Select
                    value={
                      timeFormatOptions.find(
                        (option) => option.value === (typeof value === "object" ? value?.value : value)
                      ) || value
                    }
                    options={timeFormatOptions}
                    onChange={(event) => {
                      if (event) formMethods.setValue("timeFormat", { ...event }, { shouldDirty: true });
                    }}
                  />
                </>
              )}
            />
            <div className="text-gray text-subtle mt-2 flex items-start text-xs">
              <Icon name="info" className="mr-2 mt-0.25" />
              {t("timeformat_profile_hint")}
            </div>
            <Controller
              name="weekStart"
              control={formMethods.control}
              render={({ field: { value } }) => (
                <>
                  <Label className="text-emphasis mt-6">
                    <>{t("start_of_week")}</>
                  </Label>
                  <Select
                    value={
                      weekStartOptions.find(
                        (option) => option.value === (typeof value === "object" ? value?.value : value)
                      ) || value
                    }
                    options={weekStartOptions}
                    onChange={(event) => {
                      if (event) formMethods.setValue("weekStart", { ...event }, { shouldDirty: true });
                    }}
                  />
                </>
              )}
            />
          </div>

          <SectionBottomActions align="end">
            <Button
              loading={isUpdateBtnLoading}
              disabled={isDisabled}
              color="primary"
              type="submit"
              data-testid="general-submit-button">
              <>{t(nexus ? "agenda_save_prefs" : "update")}</>
            </Button>
          </SectionBottomActions>
        </Form>

        <SettingsToggle
          toggleSwitchAtTheEnd={true}
          title={t("dynamic_booking")}
          description={t("allow_dynamic_booking")}
          disabled={mutation.isPending}
          checked={isAllowDynamicBookingChecked}
          onCheckedChange={(checked) => {
            setIsAllowDynamicBookingChecked(checked);
            mutation.mutate({ allowDynamicBooking: checked });
          }}
          switchContainerClassName="mt-6"
        />

        <SettingsToggle
          data-testid="my-seo-indexing-switch"
          toggleSwitchAtTheEnd={true}
          title={t("seo_indexing")}
          description={t("allow_seo_indexing")}
          disabled={mutation.isPending || user.organizationSettings?.allowSEOIndexing === false}
          checked={isAllowSEOIndexingChecked}
          onCheckedChange={(checked) => {
            setIsAllowSEOIndexingChecked(checked);
            mutation.mutate({ allowSEOIndexing: checked });
          }}
          switchContainerClassName="mt-6"
        />

        <SettingsToggle
          toggleSwitchAtTheEnd={true}
          title={t("monthly_digest_email")}
          description={t("monthly_digest_email")}
          disabled={mutation.isPending}
          checked={isReceiveMonthlyDigestEmailChecked}
          onCheckedChange={(checked) => {
            setIsReceiveMonthlyDigestEmailChecked(checked);
            mutation.mutate({ receiveMonthlyDigestEmail: checked });
          }}
          switchContainerClassName="mt-6"
        />

        <SettingsToggle
          toggleSwitchAtTheEnd={true}
          title={t("require_booker_email_verification")}
          description={t("require_booker_email_verification_description")}
          disabled={mutation.isPending}
          checked={isRequireBookerEmailVerificationChecked}
          onCheckedChange={(checked) => {
            setIsRequireBookerEmailVerificationChecked(checked);
            mutation.mutate({ requiresBookerEmailVerification: checked });
          }}
          switchContainerClassName="mt-6"
        />
        <TravelScheduleModal
          open={isTZScheduleOpen}
          onOpenChange={setIsTZScheduleOpen}
          setValue={formMethods.setValue}
          existingSchedules={formMethods.getValues("travelSchedules") ?? []}
        />
      </div>
    </SettingsHeader>
  );
};

export default GeneralView;
