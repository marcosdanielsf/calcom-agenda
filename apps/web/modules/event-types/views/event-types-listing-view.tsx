"use client";

import { Dialog } from "@calcom/features/components/controlled-dialog";
import { APP_NAME } from "@calcom/lib/constants";
import { extractHostTimezone, filterActiveLinks } from "@calcom/lib/hashedLinksUtils";
import { useCopy } from "@calcom/lib/hooks/useCopy";
import { useInViewObserver } from "@calcom/lib/hooks/useInViewObserver";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { useGetTheme } from "@calcom/lib/hooks/useTheme";
import { useTypedQuery } from "@calcom/lib/hooks/useTypedQuery";
import { HttpError } from "@calcom/lib/http-error";
import { parseEventTypeColor } from "@calcom/lib/isEventTypeColor";
import { localStorage } from "@calcom/lib/webstorage";
import { MembershipRole, SchedulingType } from "@calcom/prisma/enums";
import type { RouterOutputs } from "@calcom/trpc/react";
import { trpc } from "@calcom/trpc/react";
import classNames from "@calcom/ui/classNames";
import { ArrowButton } from "@calcom/ui/components/arrow-button";
import { UserAvatarGroup } from "@calcom/ui/components/avatar";
import { Badge } from "@calcom/ui/components/badge";
import { Button } from "@calcom/ui/components/button";
import { ButtonGroup } from "@calcom/ui/components/buttonGroup";
import { ConfirmationDialogContent, DialogContent } from "@calcom/ui/components/dialog";
import {
  Dropdown,
  DropdownItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@calcom/ui/components/dropdown";
import { EmptyScreen } from "@calcom/ui/components/empty-screen";
import { Label, Switch, TextField } from "@calcom/ui/components/form";
import { HorizontalTabs } from "@calcom/ui/components/navigation";
import { Skeleton } from "@calcom/ui/components/skeleton";
import { showToast } from "@calcom/ui/components/toast";
import { Tooltip } from "@calcom/ui/components/tooltip";
import {
  EventTypeEmbedButton,
  EventTypeEmbedDialog,
} from "@calcom/web/modules/embed/components/EventTypeEmbed";
import { EventTypeDescription } from "@calcom/web/modules/event-types/components";
import {
  CreateEventTypeDialog,
  type ProfileOption,
} from "@calcom/web/modules/event-types/components/CreateEventTypeDialog";
import { DuplicateDialog } from "@calcom/web/modules/event-types/components/DuplicateDialog";
import { PersonalCalendarGroups, PersonalCalendarGroupAssignment } from "@calcom/web/modules/event-types/components/PersonalCalendarGroups";
import { InfiniteSkeletonLoader } from "@calcom/web/modules/event-types/components/SkeletonLoader";
import { getNexusListColumns } from "@calcom/web/modules/event-types/lib/nexusListColumns";
import { useNexusShell, useNexusTeamCalendar } from "@calcom/web/modules/shell/NexusShell";
import { CalendarDaysIcon, SparklesIcon, PlusIcon, UserIcon, UsersIcon, RefreshCwIcon, SearchIcon } from "@coss/ui/icons";
import { useAutoAnimate } from "@formkit/auto-animate/react";
import { TRPCClientError } from "@trpc/client";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import type React from "react";
import type { FC } from "react";
import { createContext, memo, useContext, useEffect, useState } from "react";
import { z } from "zod";

type GetUserEventGroupsResponse = RouterOutputs["viewer"]["eventTypes"]["getUserEventGroups"];
type GetEventTypesFromGroupsResponse = RouterOutputs["viewer"]["eventTypes"]["getEventTypesFromGroup"];

type InfiniteEventTypeGroup = GetUserEventGroupsResponse["eventTypeGroups"][number];
type EventTypeProfile = GetUserEventGroupsResponse["profiles"][number];
type InfiniteEventType = GetEventTypesFromGroupsResponse["eventTypes"][number];

type EventTypeGroups = RouterOutputs["viewer"]["eventTypes"]["getByViewer"]["eventTypeGroups"];

type EventTypeGroup = EventTypeGroups[number];
type EventType = EventTypeGroup["eventTypes"][number];

const LIMIT = 10;

interface SearchContextType {
  searchTerm: string;
  setSearchTerm: (value: string) => void;
  debouncedSearchTerm: string;
}

const SearchContextInternal: React.Context<SearchContextType | undefined> = createContext<
  SearchContextType | undefined
>(undefined);

const useSearchContext = (): SearchContextType => {
  const context = useContext(SearchContextInternal);
  if (!context) {
    throw new Error("useSearchContext must be used within SearchProvider");
  }
  return context;
};

interface InfiniteEventTypeListProps {
  calendarGroupsEnabled?: boolean;
  groupFiltered?: boolean;
  group: InfiniteEventTypeGroup;
  readOnly: boolean;
  canCreate: boolean;
  bookerUrl: string | null;
  pages:
    | {
        nextCursor: number | null | undefined;
        eventTypes: InfiniteEventType[];
      }[]
    | undefined;
  lockedByOrg?: boolean;
  isPending?: boolean;
  debouncedSearchTerm?: string;
}

interface InfiniteTeamsTabProps {
  status?: string;
  category?: string;
  calendarGroupsEnabled?: boolean;
  personalCalendarGroup?: string;
  activeEventTypeGroup: InfiniteEventTypeGroup;
  canCreate: boolean;
}

function canCreateInProfile(profile?: EventTypeProfile): boolean {
  if (!profile || profile.readOnly || profile.eventTypesLockedByOrg) return false;
  if (!profile.teamId) return true;
  return profile.canCreateEventTypes ??
    (profile.membershipRole === MembershipRole.ADMIN || profile.membershipRole === MembershipRole.OWNER);
}

const querySchema = z.object({
  teamId: z.nullable(z.coerce.number()).optional().default(null),
});

const InfiniteTeamsTab: FC<InfiniteTeamsTabProps> = (props: InfiniteTeamsTabProps) => {
  const { activeEventTypeGroup, canCreate, personalCalendarGroup, calendarGroupsEnabled } = props;
  const { debouncedSearchTerm } = useSearchContext();
  const { t } = useLocale();

  const nexus = useNexusShell();
  const [pageIndex, setPageIndex] = useState(0);
  const term = debouncedSearchTerm.trim();
  const filtering = Boolean(nexus && (props.status || props.category || term));
  const pageKey = JSON.stringify([activeEventTypeGroup.teamId, personalCalendarGroup, props.status, props.category, term]);
  useEffect(() => {
    setPageIndex(0);
  }, [pageKey]);
  const query = trpc.viewer.eventTypes.getEventTypesFromGroup.useInfiniteQuery(
    {
      limit: LIMIT,
      personalCalendarGroup: calendarGroupsEnabled && personalCalendarGroup !== "all" ? personalCalendarGroup : undefined,
      searchQuery: term,
      calendarStatus: nexus ? props.status || undefined : undefined,
      calendarCategory: nexus ? props.category || undefined : undefined,
      searchGroupNames: nexus && calendarGroupsEnabled && term ? true : undefined,
      group: {
        teamId: activeEventTypeGroup?.teamId,
        parentId: activeEventTypeGroup?.parentId,
      },
    },
    {
      refetchOnWindowFocus: true,
      refetchOnMount: true,
      staleTime: 0,
      getNextPageParam: (lastPage: { nextCursor: number | null | undefined }) => lastPage.nextCursor,
    }
  );

  const loaded = query.data?.pages;
  const index = Math.min(pageIndex, Math.max(0, (loaded?.length ?? 1) - 1));
  const pages = nexus ? loaded?.slice(index, index + 1) : loaded;
  const hasNext = index + 1 < (loaded?.length ?? 0) || query.hasNextPage;

  const buttonInView = useInViewObserver(() => {
    if (!nexus && !query.isFetching && query.hasNextPage && query.status === "success") {
      query.fetchNextPage();
    }
  }, null);

  return (
    <div>
      {query.isError ? <button type="button" onClick={() => void query.refetch()}>{t("retry")}</button>
       : nexus && !query.isPending && !pages?.length && (filtering || !!debouncedSearchTerm || (personalCalendarGroup && personalCalendarGroup !== "all"))
        ? <p role="status" className="p-4 text-sm text-subtle">{t(query.hasNextPage ? "load_more_results" : "agenda_no_calendars")}</p>
        : !!activeEventTypeGroup && (
        <InfiniteEventTypeList
          pages={pages}
          group={activeEventTypeGroup}
          bookerUrl={activeEventTypeGroup.bookerUrl}
          readOnly={activeEventTypeGroup.metadata.readOnly}
          canCreate={canCreate}
          calendarGroupsEnabled={calendarGroupsEnabled}
          groupFiltered={index > 0 || filtering || (calendarGroupsEnabled && !!personalCalendarGroup && personalCalendarGroup !== "all")}
          isPending={query.isPending}
          debouncedSearchTerm={debouncedSearchTerm}
        />
      )}
      {nexus && (index > 0 || hasNext) && (
        <nav className="flex items-center justify-end gap-3 p-3" data-testid="calendar-pagination">
          <Button color="secondary" disabled={!index || query.isFetching} onClick={() => setPageIndex(index - 1)}>
            {t("previous")}
          </Button>
          <span aria-live="polite">{index + 1}</span>
          <Button
            color="secondary"
            disabled={!hasNext || query.isFetching}
            onClick={() => {
              if (index + 1 >= (loaded?.length ?? 0)) void query.fetchNextPage();
              setPageIndex(index + 1);
            }}>
            {t("next")}
          </Button>
        </nav>
      )}
      {!nexus && (query.data?.pages?.[0]?.eventTypes?.length ?? 0) > 0 && query.hasNextPage && (
        <div className="p-4 text-center text-default" ref={buttonInView.ref}>
          <Button
            color="minimal"
            loading={query.isFetchingNextPage}
            onClick={(): void => {
              query.fetchNextPage();
            }}>
            {t("load_more_results")}
          </Button>
        </div>
      )}
    </div>
  );
};

const Item = ({
  type,
  group,
  readOnly,
}: {
  type: EventType | InfiniteEventType;
  group: EventTypeGroup | InfiniteEventTypeGroup;
  readOnly: boolean;
}): JSX.Element => {
  const { t } = useLocale();
  const nexus = useNexusShell();
  const { resolvedTheme, forcedTheme } = useGetTheme();
  const hasDarkTheme = !forcedTheme && resolvedTheme === "dark";
  const parsedeventTypeColor = parseEventTypeColor(type.eventTypeColor);
  const eventTypeColor = parsedeventTypeColor?.[hasDarkTheme ? "darkEventTypeColor" : "lightEventTypeColor"];
  const isManagedEventType = type.schedulingType === SchedulingType.MANAGED;
  const isRoundRobinOrCollective =
    type.schedulingType === SchedulingType.ROUND_ROBIN || type.schedulingType === SchedulingType.COLLECTIVE;
  const isCurrentUserHost = "isCurrentUserHost" in type && type.isCurrentUserHost;
  const showAssignedBadge = isRoundRobinOrCollective && isCurrentUserHost;

  const content = (): JSX.Element => (
    <div>
      <span
        className="break-words font-semibold text-default ltr:mr-1 rtl:ml-1"
        data-testid={`event-type-title-${type.id}`}>
        {type.title}
      </span>
      {group.profile.slug && type.schedulingType !== SchedulingType.MANAGED ? (
        <small
          className="hidden font-normal text-subtle leading-4 sm:inline"
          data-testid={`event-type-slug-${type.id}`}>
          {`/${group.profile.slug}/${type.slug}`}
        </small>
      ) : null}
      {!isManagedEventType && type.hidden && (
        <span className="ml-2 text-gray-400 text-sm sm:hidden">{t("hidden")}</span>
      )}
      {readOnly && (
        <Badge variant="gray" className="ml-2" data-testid="readonly-badge">
          {t("readonly")}
        </Badge>
      )}
      {showAssignedBadge && (
        <Tooltip content={t("you_are_assigned_to_this_event")}>
          <Badge variant="blue" className="ml-2" data-testid="assigned-badge">
            {t("assigned")}
          </Badge>
        </Tooltip>
      )}
    </div>
  );

  return (
    <div className={classNames(eventTypeColor && "-ml-3", "relative flex-1 overflow-hidden pr-4 text-sm")}>
      {eventTypeColor && (
        <div className="absolute h-full w-0.5" style={{ backgroundColor: eventTypeColor }} />
      )}
      <div className={classNames(eventTypeColor && "ml-3")}>
        {readOnly ? (
          <div>
            {content()}
            {!nexus && <EventTypeDescription eventType={type} shortenDescription />}
          </div>
        ) : (
          <Link href={`/event-types/${type.id}?tabName=setup`} title={type.title}>
            <div>
              <span
                className="break-words font-semibold text-default ltr:mr-1 rtl:ml-1"
                data-testid={`event-type-title-${type.id}`}>
                {type.title}
              </span>
              {group.profile.slug && type.schedulingType !== SchedulingType.MANAGED ? (
                <small
                  className="hidden font-normal text-subtle leading-4 sm:inline"
                  data-testid={`event-type-slug-${type.id}`}>
                  {`/${group.profile.slug}/${type.slug}`}
                </small>
              ) : null}
              {!isManagedEventType && type.hidden && (
                <span className="ml-2 text-gray-400 text-sm sm:hidden">{t("hidden")}</span>
              )}
              {readOnly && (
                <Badge variant="gray" className="ml-2" data-testid="readonly-badge">
                  {t("readonly")}
                </Badge>
              )}
              {showAssignedBadge && (
                <Tooltip content={t("you_are_assigned_to_this_event")}>
                  <Badge variant="blue" className="ml-2" data-testid="assigned-badge">
                    {t("assigned")}
                  </Badge>
                </Tooltip>
              )}
            </div>
            {!nexus && <EventTypeDescription
              eventType={{ ...type, descriptionAsSafeHTML: type.safeDescription }}
              shortenDescription
            />}
          </Link>
        )}
      </div>
    </div>
  );
};

const MemoizedItem = memo(Item);

const NexusListColumns = ({
  type,
}: {
  type: InfiniteEventType;
}): JSX.Element => {
  const { t } = useLocale();
  const columns = getNexusListColumns(
    {
      hidden: type.hidden,
      length: type.length,
      schedulingType: type.schedulingType,
      multipleDuration: type.metadata?.multipleDuration,
      groupName: null,
    },
    t
  );
  const cells: [string, string][] = [
    [t("duration"), columns.duration.replace(/(\d)m/g, "$1 min")],
    [t("type"), type.metadata?.nexusHostless ? t("agenda_hostless") : type.seatsPerTimeSlot ? t("agenda_class") : columns.distribution],
    [t("status"), type.metadata?.nexusBookingPaused ? t("agenda_paused") : columns.status],
    [t("agenda_modified"), type.updatedAt ? new Intl.DateTimeFormat(undefined, {
      day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit",
    }).format(new Date(type.updatedAt)) : "—"],
  ];

  return (
    <dl className="mr-4 hidden shrink-0 gap-x-6 lg:flex" data-testid={`event-type-columns-${type.id}`}>
      {cells.map(([label, value]) => (
        <div key={label} className="w-24 min-w-0">
          <dt className="text-subtle text-xs">{label}</dt>
          <dd className="text-default text-sm" data-calendar-state={label === t("status") ? (type.metadata?.nexusBookingPaused ? "paused" : type.hidden ? "hidden" : "active") : undefined} title={value}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
};

export const InfiniteEventTypeList = ({
  group,
  readOnly,
  canCreate,
  pages,
  bookerUrl,
  lockedByOrg,
  isPending,
  debouncedSearchTerm,
  calendarGroupsEnabled,
  groupFiltered,
}: InfiniteEventTypeListProps): JSX.Element => {
  const { t } = useLocale();
  const nexus = useNexusShell();
  const { searchTerm } = useSearchContext();
  const canReorder =
    !groupFiltered &&
    !readOnly &&
    !searchTerm.trim() &&
    !debouncedSearchTerm?.trim() &&
    !!pages &&
    pages.at(-1)?.nextCursor == null;
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { copyToClipboard } = useCopy();
  const [parent] = useAutoAnimate<HTMLUListElement>();
  const [moveId, setMoveId] = useState<number | null>(null);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteDialogTypeId, setDeleteDialogTypeId] = useState(0);
  const [deleteDialogTypeSchedulingType, setDeleteDialogSchedulingType] = useState<SchedulingType | null>(
    null
  );
  const [privateLinkCopyIndices, setPrivateLinkCopyIndices] = useState<Record<string, number>>({});

  const utils = trpc.useUtils();
  const mutation = trpc.viewer.loggedInViewerRouter.eventTypeOrder.useMutation({
    onSuccess: async () => {
      await utils.viewer.eventTypes.getEventTypesFromGroup.invalidate();
    },
    onError: async (err) => {
      console.error(err.message);
      showToast(t("error_updating_settings"), "error");
      // REVIEW: Should we invalidate the entire router or just the `getByViewer` query?
      await utils.viewer.eventTypes.getEventTypesFromGroup.cancel();
      await utils.viewer.eventTypes.getEventTypesFromGroup.invalidate();
    },
  });

  const setHiddenMutation = trpc.viewer.eventTypesHeavy.update.useMutation({
    onMutate: async (data: { id: number; hidden?: boolean }) => {
      await utils.viewer.eventTypes.getEventTypesFromGroup.cancel();
      const previousValue = utils.viewer.eventTypes.getEventTypesFromGroup.getInfiniteData({
        limit: LIMIT,
        searchQuery: debouncedSearchTerm,
        group: { teamId: group?.teamId, parentId: group?.parentId },
      });

      if (previousValue) {
        await utils.viewer.eventTypes.getEventTypesFromGroup.setInfiniteData(
          {
            limit: LIMIT,
            searchQuery: debouncedSearchTerm,
            group: { teamId: group?.teamId, parentId: group?.parentId },
          },
          (oldData) => {
            if (!oldData) {
              return {
                pages: [],
                pageParams: [],
              };
            }
            return {
              ...oldData,
              pages: oldData.pages.map((page) => ({
                ...page,
                eventTypes: page.eventTypes.map((eventType) =>
                  eventType.id === data.id
                    ? { ...eventType, hidden: data.hidden ?? eventType.hidden }
                    : eventType
                ),
              })),
            };
          }
        );
      }

      return { previousValue };
    },
    onSuccess: async () => {
      await utils.viewer.eventTypes.getEventTypesFromGroup.invalidate();
    },
    onError: async (err, _, context) => {
      if (context?.previousValue) {
        utils.viewer.eventTypes.getEventTypesFromGroup.setInfiniteData(
          {
            limit: LIMIT,
            searchQuery: debouncedSearchTerm,
            group: { teamId: group?.teamId, parentId: group?.parentId },
          },
          () => context.previousValue
        );
      }
      console.error(err.message);
      showToast(t("error_updating_settings"), "error");
    },
  });
  const visibilityLocked = readOnly || lockedByOrg || setHiddenMutation.isPending;
  const pauseMutation = trpc.viewer.eventTypesHeavy.setBookingPause.useMutation({
    onSuccess: ({ paused }) => showToast(t(paused ? "agenda_paused" : "agenda_resumed"), "success"),
    onError: () => showToast(t("error_updating_settings"), "error"),
    onSettled: async () => {
      await utils.viewer.eventTypes.getEventTypesFromGroup.invalidate();
    },
  });

  async function moveEventType(index: number, increment: 1 | -1): Promise<void> {
    if (!canReorder || mutation.isPending || !pages) return;
    const newOrder = pages.map((page) => ({ ...page, eventTypes: [...page.eventTypes] }));
    const pageNo = Math.floor(index / LIMIT);

    const currentPositionEventType = newOrder[pageNo].eventTypes[index % LIMIT];

    const newPageNo =
      increment === -1
        ? pageNo > 0 && index % LIMIT === 0
          ? pageNo - 1
          : pageNo
        : index % LIMIT === LIMIT - 1
          ? pageNo + 1
          : pageNo;

    const newIdx = (index + increment + LIMIT) % LIMIT;
    const newPositionEventType = newOrder[newPageNo].eventTypes[newIdx];

    newOrder[pageNo].eventTypes[index % LIMIT] = newPositionEventType;
    newOrder[newPageNo].eventTypes[newIdx] = currentPositionEventType;

    await utils.viewer.eventTypes.getEventTypesFromGroup.cancel();
    const previousValue = utils.viewer.eventTypes.getEventTypesFromGroup.getInfiniteData({
      limit: LIMIT,
      searchQuery: debouncedSearchTerm,
      group: { teamId: group?.teamId, parentId: group?.parentId },
    });

    if (previousValue) {
      utils.viewer.eventTypes.getEventTypesFromGroup.setInfiniteData(
        {
          limit: LIMIT,
          searchQuery: debouncedSearchTerm,
          group: { teamId: group?.teamId, parentId: group?.parentId },
        },
        (data) => {
          if (!data) return { pages: [], pageParams: [] };

          return {
            ...data,
            pages: newOrder.map((page) => ({
              ...page,
              nextCursor: page.nextCursor ?? undefined,
            })),
          };
        }
      );
    }

    mutation.mutate({
      ids: newOrder.flatMap((page) => page.eventTypes.map((type) => type.id)),
    });
  }

  async function deleteEventTypeHandler(id: number): Promise<void> {
    const payload = { id };
    deleteMutation.mutate(payload);
  }

  // inject selection data into url for correct router history
  const openDuplicateModal = (eventType: InfiniteEventType, group: InfiniteEventTypeGroup): void => {
    const newSearchParams = new URLSearchParams(searchParams?.toString() ?? undefined);
    function setParamsIfDefined(key: string, value: string | number | boolean | null | undefined) {
      if (value) newSearchParams.set(key, value.toString());
      if (value === null) newSearchParams.delete(key);
    }
    setParamsIfDefined("dialog", "duplicate");
    setParamsIfDefined("title", eventType.title);
    setParamsIfDefined("description", eventType.description);
    setParamsIfDefined("slug", eventType.slug);
    setParamsIfDefined("id", eventType.id);
    setParamsIfDefined("length", eventType.length);
    setParamsIfDefined("pageSlug", group.profile.slug);
    router.push(`${pathname}?${newSearchParams.toString()}`);
  };

  const deleteMutation = trpc.viewer.eventTypes.delete.useMutation({
    onSuccess: () => {
      showToast(t("event_type_deleted_successfully"), "success");
      setDeleteDialogOpen(false);
    },
    onMutate: async ({ id }) => {
      await utils.viewer.eventTypes.getEventTypesFromGroup.cancel();
      const previousValue = utils.viewer.eventTypes.getEventTypesFromGroup.getInfiniteData({
        limit: LIMIT,
        searchQuery: debouncedSearchTerm,
        group: { teamId: group?.teamId, parentId: group?.parentId },
      });

      if (previousValue) {
        await utils.viewer.eventTypes.getEventTypesFromGroup.setInfiniteData(
          {
            limit: LIMIT,
            searchQuery: debouncedSearchTerm,
            group: { teamId: group?.teamId, parentId: group?.parentId },
          },
          (data) => {
            if (!data) {
              return {
                pages: [],
                pageParams: [],
              };
            }
            return {
              ...data,
              pages: data.pages.map((page) => ({
                ...page,
                eventTypes: page.eventTypes.filter((type) => type.id !== id),
              })),
            };
          }
        );
      }

      return { previousValue };
    },
    onError: (err, _, context) => {
      if (context?.previousValue) {
        utils.viewer.eventTypes.getEventTypesFromGroup.setInfiniteData(
          {
            limit: LIMIT,
            searchQuery: debouncedSearchTerm,
            group: { teamId: group?.teamId, parentId: group?.parentId },
          },
          context.previousValue
        );
      }
      if (err instanceof HttpError) {
        const message = `${err.statusCode}: ${err.message}`;
        showToast(message, "error");
        setDeleteDialogOpen(false);
      } else if (err instanceof TRPCClientError) {
        showToast(err.message, "error");
      }
    },
  });

  const [isNativeShare, setNativeShare] = useState(true);

  useEffect(() => {
    if (!navigator.share) {
      setNativeShare(false);
    }
  }, []);

  if (!pages?.[0]?.eventTypes?.length) {
    if (isPending) return <InfiniteSkeletonLoader />;
    if (nexus) return <p role="status" className="p-4 text-sm text-subtle">{t("agenda_no_calendars")}</p>;

    return group.teamId ? (
      <EmptyEventTypeList group={group} canCreate={canCreate} searchTerm={debouncedSearchTerm} />
    ) : !group.profile.eventTypesLockedByOrg ? (
      <CreateFirstEventTypeView
        slug={group.profile.slug ?? ""}
        canCreate={canCreate}
        searchTerm={debouncedSearchTerm}
      />
    ) : (
      <></>
    );
  }

  const firstItem = pages?.[0]?.eventTypes[0];
  const lastItem = pages?.[pages.length - 1]?.eventTypes[pages?.[pages.length - 1].eventTypes.length - 1];
  const isManagedEventPrefix = () => {
    return deleteDialogTypeSchedulingType === SchedulingType.MANAGED ? "_managed" : "";
  };

  const userTimezone = extractHostTimezone({
    userId: firstItem.userId,
    teamId: firstItem?.teamId,
    hosts: firstItem?.hosts,
    owner: firstItem?.owner,
    team: firstItem?.team,
  });

  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-subtle bg-default shadow-xs">
      {nexus && <div className="nexus-event-head" aria-hidden="true">
        <span>{t("agenda_calendar_name")}</span>
        {calendarGroupsEnabled && <span>{t("agenda_column_group")}</span>}
        <span>{t("duration")}</span>
        <span>{t("type")}</span>
        <span>{t("status")}</span>
        <span>{t("agenda_modified")}</span>
        <span>{t("actions")}</span>
      </div>}
      <ul ref={parent} className="static! w-full divide-y divide-subtle" data-testid="event-types">
        {pages.map((page, pageIdx) => {
          return page?.eventTypes?.map((type, index) => {
            const embedLink = `${group.profile.slug}/${type.slug}`;
            const calLink = `${bookerUrl}/${embedLink}`;

            const activeHashedLinks = type.hashedLink ? filterActiveLinks(type.hashedLink, userTimezone) : [];

            // Ensure index is within bounds for active links
            const currentIndex = privateLinkCopyIndices[type.slug] ?? 0;
            const safeIndex = activeHashedLinks.length > 0 ? currentIndex % activeHashedLinks.length : 0;

            const isPrivateURLEnabled =
              activeHashedLinks.length > 0 ? activeHashedLinks[safeIndex]?.link : "";
            const placeholderHashedLink = `${bookerUrl}/d/${isPrivateURLEnabled}/${type.slug}`;

            const isManagedEventType = type.schedulingType === SchedulingType.MANAGED;
            const isChildrenManagedEventType =
              type.metadata?.managedEventConfig !== undefined &&
              type.schedulingType !== SchedulingType.MANAGED;
            const paused = type.metadata?.nexusBookingPaused === true;
            const calendarActions = nexus && (
              <>
                {!isManagedEventType && !type.metadata?.nexusHostless && (
                  <DropdownMenuItem onSelect={async () => {
                    try {
                      if (navigator.share) await navigator.share({ title: type.title, url: calLink });
                      else {
                        await navigator.clipboard.writeText(calLink);
                        showToast(t("link_copied"), "success");
                      }
                    } catch (error) {
                      if (!(error instanceof DOMException && error.name === "AbortError")) showToast(t("failed"), "error");
                    }
                  }}>
                    {t("share")}
                  </DropdownMenuItem>
                )}
                {calendarGroupsEnabled && !readOnly && !type.parentId && (
                  <DropdownMenuItem onSelect={() => setMoveId(type.id)}>
                    {t("agenda_move_group")}
                  </DropdownMenuItem>
                )}
              </>
            );
            const pauseAction = nexus && !type.metadata?.nexusHostless &&
              !readOnly &&
              !lockedByOrg &&
              !isManagedEventType &&
              !isChildrenManagedEventType && (
                <DropdownMenuItem className="outline-none">
                  <DropdownItem
                    type="button"
                    disabled={pauseMutation.isPending}
                    data-testid={`event-type-pause-${type.id}`}
                    onClick={() => pauseMutation.mutate({ eventTypeId: type.id, paused: !paused })}>
                    {t(paused ? "agenda_resume" : "agenda_pause")}
                  </DropdownItem>
                </DropdownMenuItem>
              );
            return (
              <li key={type.id}>
                <div className="flex w-full items-center justify-between transition hover:bg-cal-muted">
                  <div className={classNames(nexus && "nexus-event-row","group flex w-full max-w-full items-center justify-between overflow-hidden px-4 py-4 sm:px-6")}>
                    {canReorder && !(firstItem && firstItem.id === type.id) && (
                      <ArrowButton
                        onClick={() => moveEventType(LIMIT * pageIdx + index, -1)}
                        arrowDirection="up"
                      />
                    )}

                    {canReorder && !(lastItem && lastItem.id === type.id) && (
                      <ArrowButton
                        onClick={() => moveEventType(LIMIT * pageIdx + index, 1)}
                        arrowDirection="down"
                      />
                    )}
                    <MemoizedItem type={type} group={group} readOnly={readOnly} />
                    {nexus && calendarGroupsEnabled && <div className="nexus-event-group">
                      {!readOnly && !type.parentId ? <PersonalCalendarGroupAssignment eventTypeId={type.id} teamId={group.teamId ?? undefined} /> : "—"}
                    </div>}
                    {nexus && <NexusListColumns type={type} />}
                    <div className="mt-4 hidden sm:mt-0 sm:flex">
                      <div className="flex justify-between space-x-2 rtl:space-x-reverse">
                        {!!type.teamId && !isManagedEventType && (
                          <UserAvatarGroup
                            className="relative right-3"
                            size="sm"
                            truncateAfter={4}
                            hideTruncatedAvatarsCount={true}
                            users={type?.users ?? []}
                          />
                        )}
                        {isManagedEventType && type?.children && type.children?.length > 0 && (
                          <UserAvatarGroup
                            className="relative right-3"
                            size="sm"
                            truncateAfter={4}
                            hideTruncatedAvatarsCount={true}
                            users={type?.children.flatMap((ch) => ch.users) ?? []}
                          />
                        )}
                        <div className="flex items-center justify-between space-x-2 rtl:space-x-reverse">
                          {!isManagedEventType && (
                            <>
                              {type.hidden && !nexus && (
                                <span className="text-gray-400 text-sm">{t("hidden")}</span>
                              )}
                              <Tooltip
                                content={
                                  type.hidden ? t("show_eventtype_on_profile") : t("hide_from_profile")
                                }>
                                <div className="self-center rounded-md p-2">
                                  <Switch
                                    name="Hidden"
                                    disabled={visibilityLocked || type.metadata?.nexusHostless}
                                    checked={!type.hidden}
                                    onCheckedChange={() => {
                                      if (visibilityLocked) return;
                                      setHiddenMutation.mutate({
                                        id: type.id,
                                        hidden: !type.hidden,
                                      });
                                    }}
                                  />
                                </div>
                              </Tooltip>
                            </>
                          )}

                          <ButtonGroup combined>
                            {!isManagedEventType && !type.metadata?.nexusHostless && (
                              <>
                                <Tooltip content={t("preview")}>
                                  <Button
                                    data-testid="preview-link-button"
                                    color="secondary"
                                    target="_blank"
                                    variant="icon"
                                    href={calLink}
                                    StartIcon="external-link"
                                  />
                                </Tooltip>

                                <Tooltip content={t("copy_link")}>
                                  <Button
                                    color="secondary"
                                    variant="icon"
                                    StartIcon="link"
                                    onClick={() => {
                                      showToast(t("link_copied"), "success");
                                      copyToClipboard(calLink);
                                    }}
                                  />
                                </Tooltip>

                                {isPrivateURLEnabled && (
                                  <Tooltip content={t("copy_private_link_to_event")}>
                                    <Button
                                      color="secondary"
                                      variant="icon"
                                      StartIcon="venetian-mask"
                                      onClick={() => {
                                        showToast(t("private_link_copied"), "success");
                                        copyToClipboard(placeholderHashedLink);
                                        setPrivateLinkCopyIndices((prev) => {
                                          const prevIndex = prev[type.slug] ?? 0;
                                          const nextIndex = (prevIndex + 1) % activeHashedLinks.length;
                                          return {
                                            ...prev,
                                            [type.slug]: nextIndex,
                                          };
                                        });
                                      }}
                                    />
                                  </Tooltip>
                                )}
                              </>
                            )}
                            <Dropdown modal={false}>
                              <DropdownMenuTrigger asChild data-testid={`event-type-options-${type.id}`}>
                                <Button
                                  type="button"
                                  variant="icon"
                                  color="secondary"
                                  StartIcon="ellipsis"
                                  // Unusual practice to use radix state open but for some reason this dropdown and only this dropdown clears the border radius of this button.
                                  className="ltr:radix-state-open:rounded-r-(--btn-group-radius) rtl:radix-state-open:rounded-l-(--btn-group-radius)"
                                />
                              </DropdownMenuTrigger>
                              <DropdownMenuContent>
                                {calendarActions}
                                {pauseAction}
                                {!readOnly && (
                                  <DropdownMenuItem>
                                    <DropdownItem
                                      type="button"
                                      data-testid={`event-type-edit-${type.id}`}
                                      StartIcon="pencil"
                                      onClick={() => router.push(`/event-types/${type.id}`)}>
                                      {t("edit")}
                                    </DropdownItem>
                                  </DropdownMenuItem>
                                )}
                                {/* readonly is only set when we are on a team - if we are on a user event type null will be the value. */}
                                {!readOnly && !isManagedEventType && !type.metadata?.nexusHostless && !isChildrenManagedEventType && (
                                  <DropdownMenuItem className="outline-none">
                                    <DropdownItem
                                      type="button"
                                      data-testid={`event-type-duplicate-${type.id}`}
                                      StartIcon="copy"
                                      onClick={() => openDuplicateModal(type, group)}>
                                      {t("duplicate")}
                                    </DropdownItem>
                                  </DropdownMenuItem>
                                )}
                                {!isManagedEventType && !type.metadata?.nexusHostless && (
                                  <DropdownMenuItem className="outline-none">
                                    <EventTypeEmbedButton
                                      namespace={type.slug}
                                      as={DropdownItem}
                                      type="button"
                                      StartIcon="code"
                                      className="w-full rounded-none"
                                      embedUrl={encodeURIComponent(embedLink)}
                                      eventId={type.id}>
                                      {t("embed")}
                                    </EventTypeEmbedButton>
                                  </DropdownMenuItem>
                                )}
                                {/* readonly is only set when we are on a team - if we are on a user event type null will be the value. */}
                                {!readOnly && !isChildrenManagedEventType && (
                                  <>
                                    <DropdownMenuSeparator />
                                    <DropdownMenuItem>
                                      <DropdownItem
                                        color="destructive"
                                        onClick={() => {
                                          setDeleteDialogOpen(true);
                                          setDeleteDialogTypeId(type.id);
                                          setDeleteDialogSchedulingType(type.schedulingType);
                                        }}
                                        StartIcon="trash"
                                        className="w-full rounded-t-none">
                                        {t("delete")}
                                      </DropdownItem>
                                    </DropdownMenuItem>
                                  </>
                                )}
                              </DropdownMenuContent>
                            </Dropdown>
                          </ButtonGroup>
                        </div>
                      </div>
                    </div>
                  </div>
                  <div className="mx-5 flex min-w-9 sm:hidden">
                    <Dropdown>
                      <DropdownMenuTrigger asChild data-testid={`event-type-options-${type.id}`}>
                        <Button type="button" variant="icon" color="secondary" StartIcon="ellipsis" />
                      </DropdownMenuTrigger>
                      <DropdownMenuPortal>
                        <DropdownMenuContent>
                          {calendarActions}
                          {pauseAction}
                          {!isManagedEventType && !type.metadata?.nexusHostless && (
                            <>
                              <DropdownMenuItem className="outline-none">
                                <DropdownItem
                                  href={calLink}
                                  target="_blank"
                                  StartIcon="external-link"
                                  className="w-full rounded-none">
                                  {t("preview")}
                                </DropdownItem>
                              </DropdownMenuItem>
                              <DropdownMenuItem className="outline-none">
                                <DropdownItem
                                  data-testid={`event-type-copy-${type.id}`}
                                  onClick={() => {
                                    navigator.clipboard.writeText(calLink);
                                    showToast(t("link_copied"), "success");
                                  }}
                                  StartIcon="clipboard"
                                  className="w-full rounded-none text-left">
                                  {t("copy_link")}
                                </DropdownItem>
                              </DropdownMenuItem>
                            </>
                          )}
                          {isNativeShare && !nexus ? (
                            <DropdownMenuItem className="outline-none">
                              <DropdownItem
                                data-testid={`event-type-duplicate-${type.id}`}
                                onClick={() => {
                                  navigator
                                    .share({
                                      title: t("share"),
                                      text: t("share_event", {
                                        appName: APP_NAME,
                                      }),
                                      url: calLink,
                                    })
                                    .then(() => showToast(t("link_shared"), "success"))
                                    .catch(() => showToast(t("failed"), "error"));
                                }}
                                StartIcon="upload"
                                className="w-full rounded-none">
                                {t("share")}
                              </DropdownItem>
                            </DropdownMenuItem>
                          ) : null}
                          {!readOnly && (
                            <DropdownMenuItem className="outline-none">
                              <DropdownItem
                                onClick={() => router.push(`/event-types/${type.id}`)}
                                StartIcon="pencil"
                                className="w-full rounded-none">
                                {t("edit")}
                              </DropdownItem>
                            </DropdownMenuItem>
                          )}
                          {!readOnly && !isManagedEventType && !type.metadata?.nexusHostless && !isChildrenManagedEventType && (
                            <DropdownMenuItem className="outline-none">
                              <DropdownItem
                                onClick={() => openDuplicateModal(type, group)}
                                StartIcon="copy"
                                data-testid={`event-type-duplicate-${type.id}`}>
                                {t("duplicate")}
                              </DropdownItem>
                            </DropdownMenuItem>
                          )}
                          {/* readonly is only set when we are on a team - if we are on a user event type null will be the value. */}
                          {!readOnly && !isChildrenManagedEventType && (
                            <DropdownMenuItem className="outline-none">
                              <DropdownItem
                                color="destructive"
                                onClick={() => {
                                  setDeleteDialogOpen(true);
                                  setDeleteDialogTypeId(type.id);
                                  setDeleteDialogSchedulingType(type.schedulingType);
                                }}
                                StartIcon="trash"
                                className="w-full rounded-t-none">
                                {t("delete")}
                              </DropdownItem>
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator />
                          {!isManagedEventType && (
                            <div className="flex h-9 cursor-pointer flex-row items-center justify-between rounded-b-lg px-4 py-2 transition hover:bg-subtle">
                              <Skeleton
                                as={Label}
                                htmlFor="hiddenSwitch"
                                className="mt-2 inline cursor-pointer self-center pr-2">
                                {type.hidden ? t("show_eventtype_on_profile") : t("hide_from_profile")}
                              </Skeleton>
                              <Switch
                                id="hiddenSwitch"
                                name="Hidden"
                                disabled={visibilityLocked || type.metadata?.nexusHostless}
                                checked={!type.hidden}
                                onCheckedChange={() => {
                                  if (visibilityLocked) return;
                                  setHiddenMutation.mutate({
                                    id: type.id,
                                    hidden: !type.hidden,
                                  });
                                }}
                              />
                            </div>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenuPortal>
                    </Dropdown>
                  </div>
                </div>
              </li>
            );
          });
        })}
      </ul>

      {moveId !== null && (
        <Dialog open onOpenChange={(open) => { if (!open) setMoveId(null); }}>
          <DialogContent title={t("agenda_move_group")}>
            <PersonalCalendarGroupAssignment eventTypeId={moveId} teamId={group.teamId ?? undefined} />
          </DialogContent>
        </Dialog>
      )}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <ConfirmationDialogContent
          variety="danger"
          title={t(`delete${isManagedEventPrefix()}_event_type`)}
          confirmBtnText={t(`confirm_delete_event_type`)}
          loadingText={t(`confirm_delete_event_type`)}
          isPending={deleteMutation.isPending}
          onConfirm={(e) => {
            e.preventDefault();
            deleteEventTypeHandler(deleteDialogTypeId);
          }}>
          <p className="mt-5">
            {deleteDialogTypeSchedulingType === SchedulingType.MANAGED ? (
              <ul className="ml-4 list-disc">
                <li>{t("delete_managed_event_type_description_1")}</li>
                <li>{t("delete_managed_event_type_description_2")}</li>
              </ul>
            ) : (
              t("delete_event_type_description")
            )}
          </p>
        </ConfirmationDialogContent>
      </Dialog>
    </div>
  );
};

const CreateFirstEventTypeView = ({
  slug,
  canCreate,
  searchTerm,
}: { slug: string; canCreate: boolean; searchTerm?: string }) => {
  const { t } = useLocale();

  return (
    <EmptyScreen
      Icon="link"
      headline={searchTerm ? t("no_result_found_for", { searchTerm }) : t("new_event_type_heading")}
      description={t("new_event_type_description")}
      className="mb-16 min-h-80 px-4 py-8"
      buttonRaw={canCreate && !searchTerm ? (
        <Button href={`?dialog=new&eventPage=${slug}`} variant="button">
          {t("create")}
        </Button>
      ) : undefined}
    />
  );
};

function NewCalendarMenu({ profiles }: { profiles: ProfileOption[] }) {
  const { t } = useLocale();
  const router = useRouter();
  const team = useNexusTeamCalendar();
  const personal = profiles.find(profile => !profile.teamId);
  const [open, setOpen] = useState(false);
  const start = (kind: "personal" | "manual" | "class" | "ai" | "hostless" | "round_robin" | "collective") => {
    setOpen(false);
    if (kind === "round_robin" || kind === "collective") return team?.(kind);
    if (personal) {
      const params = new URLSearchParams({ dialog: "new", eventPage: personal.slug ?? "", preset: kind });
      router.push(`/event-types?${params}`);
    }
  };
  return <Dropdown open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger asChild>
      <Button data-testid="new-event-type" StartIcon="plus">{t("agenda_new_calendar")}</Button>
    </DropdownMenuTrigger>
    <DropdownMenuPortal>
      <DropdownMenuContent align="start" className="nexus-calendar-menu">
        <p>{t("agenda_presets")}</p>
        {personal && <DropdownMenuItem onSelect={() => start("personal")}><UserIcon />
          <span>{t("agenda_private_booking")}<small>{t("agenda_private_booking_hint")}</small></span></DropdownMenuItem>}
        {team && <DropdownMenuItem onSelect={() => start("round_robin")}><RefreshCwIcon />
          <span>{t("agenda_distribution_round_robin")}<small>{t("agenda_rotation_hint")}</small></span></DropdownMenuItem>}
        {personal && <DropdownMenuItem onSelect={() => start("class")}><CalendarDaysIcon />
          <span>{t("agenda_class")}<small>{t("agenda_class_hint")}</small></span></DropdownMenuItem>}
        {team && <DropdownMenuItem onSelect={() => start("collective")}><UsersIcon />
          <span>{t("agenda_collective_booking")}<small>{t("agenda_collective_hint")}</small></span></DropdownMenuItem>}
        {personal && <><DropdownMenuItem onSelect={() => start("hostless")}><CalendarDaysIcon />
          <span>{t("agenda_hostless")}<small>{t("agenda_hostless_hint")}</small></span></DropdownMenuItem>
          <DropdownMenuItem onSelect={() => start("ai")}><SparklesIcon />
            <span>{t("agenda_create_ai")}<small>{t("agenda_ai_hint")}</small></span></DropdownMenuItem>
          <DropdownMenuSeparator /><p>{t("agenda_manual")}</p>
          <DropdownMenuItem onSelect={() => start("manual")}><PlusIcon />
            <span>{t("agenda_from_scratch")}<small>{t("agenda_from_scratch_hint")}</small></span></DropdownMenuItem></>}
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </Dropdown>;
}

const CTA = ({ profileOptions }: { profileOptions: ProfileOption[] }) => {
  const { t } = useLocale();
  const nexus = useNexusShell();
  const { searchTerm, setSearchTerm } = useSearchContext();

  if (!nexus && !profileOptions.length) return null;

  return (
    <div className={classNames(nexus && "nexus-event-actions", "flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4")}>
      <TextField
        className="w-full sm:max-w-64"
        addOnLeading={<SearchIcon className="h-4 w-4 text-subtle" />}
        containerClassName="w-full sm:max-w-64 focus:ring-offset-0! *:mb-0"
        type="search"
        aria-label={t("search")}
        value={searchTerm}
        autoComplete="false"
        onChange={(e) => {
          setSearchTerm(e.target.value);
        }}
        placeholder={t(nexus ? "agenda_calendar_search" : "search")}
      />
      {profileOptions.length > 0 && (
        <>
          {nexus ? <NewCalendarMenu profiles={profileOptions} /> :
            <Button data-testid="new-event-type" href={`?dialog=new&eventPage=${profileOptions[0]?.slug ?? ""}`}>{t("new")}</Button>}
          <CreateEventTypeDialog profileOptions={profileOptions} />
        </>
      )}
    </div>
  );
};

const EmptyEventTypeList = ({
  group,
  canCreate,
  searchTerm,
}: {
  group: EventTypeGroup | InfiniteEventTypeGroup;
  canCreate: boolean;
  searchTerm?: string;
}) => {
  const { t } = useLocale();
  return (
    <EmptyScreen
      Icon="link"
      headline={searchTerm ? t("no_result_found_for", { searchTerm }) : t("team_no_event_types")}
      description={t("new_team_event_type_description")}
      className="mb-16 min-h-80 px-4 py-8"
      buttonRaw={canCreate && !searchTerm ? (
        <Button href={`?dialog=new&eventPage=${group.profile.slug}&teamId=${group.teamId}`} variant="button">
          {t("create")}
        </Button>
      ) : undefined}
    />
  );
};

const InfiniteScrollMain = ({
  actions,
  eventTypeGroups,
  profiles,
}: {
  actions: React.ReactNode;
  eventTypeGroups: GetUserEventGroupsResponse["eventTypeGroups"];
  profiles: GetUserEventGroupsResponse["profiles"];
}) => {
  const searchParams = useSearchParams();
  const nexus = useNexusShell();
  const { t } = useLocale();
  const { data } = useTypedQuery(querySchema);
  const tabs = eventTypeGroups.map((item) => ({
    name: item.profile.name?.trim() || item.profile.slug || t(item.teamId ? "team" : "personal"),
    href: item.teamId ? `/event-types?teamId=${item.teamId}` : "/event-types",
    avatar: item.profile.image,
    "data-testid": item.profile.name ?? "",
    matchFullPath: true,
  }));

  const activeEventTypeGroup =
    eventTypeGroups.find((item) => item.teamId === data.teamId) ?? eventTypeGroups[0];
  const activeProfile = profiles.find((profile) => (profile.teamId ?? null) === (activeEventTypeGroup?.teamId ?? null));
  const hasGroups = eventTypeGroups.length > 1;
  const router = useRouter();
  const [status, setStatus] = useState("");
  const [category, setCategory] = useState("");
  const rawGroup = searchParams?.get("calendarGroup");
  const personalCalendarGroup = rawGroup && /^(all|ungrouped|[0-9a-f-]{36})$/i.test(rawGroup) ? rawGroup : "all";
  const calendarGroupsEnabled = !!activeProfile && !activeProfile.readOnly && (!activeProfile.teamId || activeProfile.membershipRole === MembershipRole.ADMIN || activeProfile.membershipRole === MembershipRole.OWNER);

  return (
    <>
      <div
        className={classNames(nexus && "nexus-event-catalog")}>
        <div className="min-w-0">
          {nexus && <div className="nexus-calendar-filters">
          {nexus && calendarGroupsEnabled && <PersonalCalendarGroups key={activeEventTypeGroup?.teamId ?? "personal"} teamId={activeEventTypeGroup?.teamId ?? undefined} filter={personalCalendarGroup} onFilterChange={(value) => {
            const params = new URLSearchParams(searchParams?.toString());
            if (value === "all") params.delete("calendarGroup");
            else params.set("calendarGroup", value);
            router.replace(`/event-types${params.size ? `?${params}` : ""}`);
          }} />}
            <select aria-label={t("status")} value={status} onChange={event => setStatus(event.target.value)}>
              <option value="">{t("status")}: {t("agenda_group_all")}</option>
              <option value="active">{t("agenda_status_active")}</option>
              <option value="hidden">{t("hidden")}</option>
              <option value="paused">{t("agenda_paused")}</option>
            </select>
            <select aria-label={t("type")} value={category} onChange={event => setCategory(event.target.value)}>
              <option value="">{t("type")}: {t("agenda_group_all")}</option>
              <option value="personal">{t("agenda_distribution_personal")}</option>
              <option value="ROUND_ROBIN">{t("agenda_distribution_round_robin")}</option>
              <option value="COLLECTIVE">{t("agenda_distribution_collective")}</option>
              <option value="class">{t("agenda_class")}</option>
              <option value="hostless">{t("agenda_hostless")}</option>
              <option value="MANAGED">{t("agenda_distribution_managed")}</option>
            </select>
            {tabs.length > 0 && <select aria-label={t("agenda_belongs")} value={tabs[eventTypeGroups.indexOf(activeEventTypeGroup)]?.href ?? ""}
              onChange={event => router.replace(event.target.value)}>
              {tabs.map(tab => <option key={tab.href} value={tab.href}>{t("agenda_belongs")}: {tab.name}</option>)}
            </select>}
          </div>}
          {nexus && actions}
          {!nexus && hasGroups && (
            <div>
              <HorizontalTabs tabs={tabs} />
            </div>
          )}
          {activeEventTypeGroup && (
            <InfiniteTeamsTab category={category} status={status} activeEventTypeGroup={activeEventTypeGroup} canCreate={canCreateInProfile(activeProfile)} calendarGroupsEnabled={nexus && calendarGroupsEnabled} personalCalendarGroup={nexus ? personalCalendarGroup : undefined} />
          )}
          {nexus && eventTypeGroups.length === 0 && <p role="status">{t("agenda_no_calendars")}</p>}
          {!nexus && eventTypeGroups.length === 0 && (
            <CreateFirstEventTypeView slug={activeProfile?.slug ?? ""} canCreate={canCreateInProfile(activeProfile)} />
          )}
        </div>
      </div>
      <EventTypeEmbedDialog />
      {searchParams?.get("dialog") === "duplicate" && <DuplicateDialog />}
    </>
  );
};

type Props = {
  userEventGroupsData: GetUserEventGroupsResponse;
  user: {
    id: number;
    completedOnboarding?: boolean;
  } | null;
};

export const EventTypesCTA = ({ userEventGroupsData, inline = false }: Omit<Props, "user"> & { inline?: boolean }) => {
  const nexus = useNexusShell();
  if (inline !== nexus) return null;
  const profileOptions =
    userEventGroupsData.profiles
      ?.filter(canCreateInProfile)
      ?.map((profile) => {
        const permissions = profile.teamId
          ? userEventGroupsData.teamPermissions[profile.teamId]
          : {
              // always can create eventType on personal level
              canCreateEventType: true,
            };

        return {
          teamId: profile.teamId,
          label: profile.name || profile.slug,
          image: profile.image,
          membershipRole: profile.membershipRole,
          slug: profile.slug,
          permissions,
        };
      }) ?? [];

  return <CTA profileOptions={profileOptions} />;
};

const EventTypesPage = ({ userEventGroupsData, user }: Props) => {
  const router = useRouter();

  useEffect(() => {
    /**
     * During signup, if the account already exists, we redirect the user to /event-types instead of onboarding.
     * Adding this redirection logic here as well to ensure the user is redirected to the correct redirectUrl.
     */
    const redirectUrl = localStorage.getItem("onBoardingRedirect");
    localStorage.removeItem("onBoardingRedirect");
    if (redirectUrl) {
      router.push(redirectUrl);
    }
  }, [router]);

  return (
    <InfiniteScrollMain
      actions={<EventTypesCTA userEventGroupsData={userEventGroupsData} inline />}
      profiles={userEventGroupsData.profiles}
      eventTypeGroups={userEventGroupsData.eventTypeGroups}
    />
  );
};

export const SearchContext: React.Context<SearchContextType | undefined> = SearchContextInternal;

export default EventTypesPage;
