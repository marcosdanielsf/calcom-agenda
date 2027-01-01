"use client";

import useAddAppMutation from "@calcom/app-store/_utils/useAddAppMutation";
import { InstallAppButton } from "@calcom/app-store/InstallAppButton";
import DisconnectIntegrationModal from "@calcom/features/apps/components/DisconnectIntegrationModal";
import SettingsHeader from "@calcom/features/settings/appDir/SettingsHeader";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import type { RouterOutputs } from "@calcom/trpc/react";
import { trpc } from "@calcom/trpc/react";
import { Button } from "@calcom/ui/components/button";
import { EmptyScreen } from "@calcom/ui/components/empty-screen";
import { ShellSubHeading } from "@calcom/ui/components/layout";
import { List } from "@calcom/ui/components/list";
import { showToast } from "@calcom/ui/components/toast";
import { revalidateSettingsCalendars } from "@calcom/web/app/cache/path/settings/my-account";
import AppListCardWebWrapper from "@calcom/web/modules/apps/components/AppListCardWebWrapper";
import { SkeletonLoader } from "@calcom/web/modules/apps/components/SkeletonLoader";
import { SelectedCalendarsSettingsWebWrapper } from "@calcom/web/modules/calendars/components/SelectedCalendarsSettingsWebWrapper";
import { useNexusShell } from "@calcom/web/modules/shell/NexusShell";
import SubHeadingTitleWithConnections from "@components/integrations/SubHeadingTitleWithConnections";
import useRouterQuery from "@lib/hooks/useRouterQuery";
import { QueryCell } from "@lib/QueryCell";
import { Suspense, useEffect, useState } from "react";
import { DestinationCalendarSettingsWebWrapper } from "./DestinationCalendarSettingsWebWrapper";

type CalendarListContainerProps = {
  connectedCalendars: RouterOutputs["viewer"]["calendars"]["connectedCalendars"];
  installedCalendars: RouterOutputs["viewer"]["apps"]["integrations"];
  heading?: boolean;
  fromOnboarding?: boolean;
};

type Props = {
  onChanged: () => unknown | Promise<unknown>;
  fromOnboarding?: boolean;
  destinationCalendarId?: string;
  isPending?: boolean;
};

function CalendarList(props: Props): JSX.Element {
  const { t } = useLocale();
  const query = trpc.viewer.apps.integrations.useQuery({ variant: "calendar", onlyInstalled: false });

  return (
    <QueryCell
      query={query}
      success={({ data }) => (
        <List>
          {data.items.map((item) => (
            <AppListCardWebWrapper
              title={item.name}
              key={item.name}
              logo={item.logo}
              description={item.description}
              shouldHighlight
              slug={item.slug}
              actions={
                <InstallAppButton
                  type={item.type}
                  render={(buttonProps) => (
                    <Button color="secondary" {...buttonProps}>
                      {t("connect")}
                    </Button>
                  )}
                  onChanged={() => props.onChanged()}
                />
              }
            />
          ))}
        </List>
      )}
    />
  );
}

function NexusConnections() {
  const { t } = useLocale();
  const utils = trpc.useUtils();
  const [removeId, setRemoveId] = useState<number | null>(null);
  const query = trpc.viewer.apps.integrations.useQuery(
    { onlyInstalled: false, includeTeamInstalledApps: false },
    { refetchOnWindowFocus: "always" }
  );
  const refresh = () => {
    void utils.viewer.apps.integrations.invalidate();
    void utils.viewer.calendars.connectedCalendars.invalidate();
    void revalidateSettingsCalendars();
  };
  const remove = trpc.viewer.credentials.delete.useMutation({
    onSuccess: refresh,
    onError: () => showToast(t("error_removing_app"), "error"),
    onSettled: () => setRemoveId(null),
  });
  const install = useAddAppMutation(null, {
    onError: () => showToast(t("agenda_connect_retry"), "error"),
  });
  if (query.isError) {
    return (
      <Button color="secondary" onClick={() => query.refetch()}>
        {t("retry")}
      </Button>
    );
  }
  if (!query.data) return <SkeletonLoader />;
  const providers = [
    { slug: "office365-calendar", name: "Outlook" },
    { slug: "zoom", name: "Zoom" },
    { slug: "msteams", name: "Microsoft Teams" },
  ];
  return (
    <section className="border-subtle mb-5 divide-y rounded-lg border" aria-label={t("agenda_connections")}>
      {providers.map(({ slug, name }) => {
        const app = query.data.items.find((item) => item.slug === slug);
        const ids = app?.userCredentialIds ?? [];
        const connected = ids.some((id) => !app?.invalidCredentialIds.includes(id));
        const isVideo = slug !== "office365-calendar";
        return (
          <div key={slug} className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div>
              <h3 className="text-emphasis text-sm font-medium">{name}</h3>
              <p className="text-subtle text-sm">
                {!app
                  ? t("agenda_connection_unavailable")
                  : connected
                    ? t("connected")
                    : ids.length
                      ? t("agenda_authorize_again")
                      : slug === "msteams"
                        ? t("agenda_teams_account")
                        : t(isVideo ? "conferencing" : "calendar")}
              </p>
            </div>
            {app && (!connected || !isVideo) && (
              <Button
                color="secondary"
                disabled={install.isPending || remove.isPending}
                onClick={() =>
                  install.mutate({
                    type: app.type,
                    returnTo: window.location.origin + "/settings/my-account/calendars",
                  })
                }>
                {connected ? t("add_calendar") : t("connect")}
              </Button>
            )}
            {isVideo &&
              ids.map((id, index) => (
                <Button
                  key={id}
                  color="secondary"
                  disabled={remove.isPending}
                  onClick={() => setRemoveId(id)}>
                  {ids.length === 1 ? t("disconnect") : t("agenda_disconnect_account", { number: index + 1 })}
                  {ids.length > 1 &&
                    app?.invalidCredentialIds.includes(id) &&
                    " · " + t("agenda_expired_account")}
                </Button>
              ))}
          </div>
        );
      })}
      <DisconnectIntegrationModal
        credentialId={removeId}
        isOpen={removeId !== null}
        handleModelClose={() => setRemoveId(null)}
        handleRemoveApp={({ credentialId }) => {
          if (!remove.isPending && credentialId === removeId) remove.mutate({ id: credentialId });
        }}
      />
    </section>
  );
}

const AddCalendarButton = (): JSX.Element => {
  const { t } = useLocale();
  return (
    <Button color="secondary" StartIcon="plus" href="/apps/categories/calendar">
      {t("add_calendar")}
    </Button>
  );
};

export const CalendarListContainerSkeletonLoader = (): JSX.Element => {
  const { t } = useLocale();
  return (
    <SettingsHeader
      title={t("calendars")}
      description={t("calendars_description")}
      CTA={<AddCalendarButton />}>
      <SkeletonLoader />
    </SettingsHeader>
  );
};

export function CalendarListContainer({
  connectedCalendars: data,
  installedCalendars,
  heading = true,
  fromOnboarding,
}: CalendarListContainerProps): JSX.Element {
  const { t } = useLocale();
  const isNexusShell = useNexusShell();
  const { error, setQuery: setError } = useRouterQuery("error");

  useEffect(() => {
    if (error === "account_already_linked" || error === "no_default_calendar") {
      showToast(t(error), "error", { id: error });
      setError(undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const utils = trpc.useUtils();
  const onChanged = (): void => {
    Promise.allSettled([
      utils.viewer.apps.integrations.invalidate(
        { variant: "calendar", onlyInstalled: true },
        {
          exact: true,
        }
      ),
      utils.viewer.calendars.connectedCalendars.invalidate(),
      revalidateSettingsCalendars(),
    ]);
  };
  const mutation = trpc.viewer.calendars.setDestinationCalendar.useMutation({
    onSuccess: () => {
      utils.viewer.calendars.connectedCalendars.invalidate();
      revalidateSettingsCalendars();
    },
  });

  let content = null;
  if (!!data.connectedCalendars.length || !!installedCalendars?.items.length) {
    let headingContent = null;
    if (heading) {
      headingContent = (
        <>
          <DestinationCalendarSettingsWebWrapper connectedCalendars={data} />
          <Suspense fallback={<SkeletonLoader />}>
            <SelectedCalendarsSettingsWebWrapper
              onChanged={onChanged}
              fromOnboarding={fromOnboarding}
              destinationCalendarId={data.destinationCalendar?.externalId}
              isPending={mutation.isPending}
              connectedCalendars={data}
            />
          </Suspense>
        </>
      );
    }
    content = headingContent;
  } else if (fromOnboarding) {
    content = (
      <>
        {!!data?.connectedCalendars.length && (
          <ShellSubHeading
            className="mt-4"
            title={<SubHeadingTitleWithConnections title={t("connect_additional_calendar")} />}
          />
        )}
        <CalendarList onChanged={onChanged} />
      </>
    );
  } else {
    content = (
      <EmptyScreen
        Icon="calendar"
        headline={t("no_category_apps", {
          category: t("calendar").toLowerCase(),
        })}
        description={t(`no_category_apps_description_calendar`)}
        buttonRaw={
          isNexusShell ? (
            <p className="text-subtle text-sm">{t("nexus_google_connection_lives_in_tab")}</p>
          ) : (
            <Button
              EndIcon="external-link"
              color="secondary"
              data-testid="connect-calendar-apps"
              href="/apps/categories/calendar">
              {t("connect_your_first_calendar")}
            </Button>
          )
        }
      />
    );
  }

  return (
    <SettingsHeader
      title={t("calendars")}
      description={t("calendars_description")}
      CTA={isNexusShell ? undefined : <AddCalendarButton />}>
      {isNexusShell && !fromOnboarding && <NexusConnections />}
      {content}
    </SettingsHeader>
  );
}
