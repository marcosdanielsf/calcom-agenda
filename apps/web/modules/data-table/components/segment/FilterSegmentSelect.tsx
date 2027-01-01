import type {
  CombinedFilterSegment,
  FilterSegmentOutput,
  SystemFilterSegmentInternal,
  UserFilterSegment,
} from "@calcom/features/data-table/lib/types";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { Button } from "@calcom/ui/components/button";
import {
  Dropdown,
  DropdownItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuTrigger,
} from "@calcom/ui/components/dropdown";
import { Icon, type IconName } from "@calcom/ui/components/icon";
import { useMemo, useState } from "react";
import { useDataTable } from "~/data-table/hooks";
import { segmentTableIdentifier } from "../../hooks/useSegments";
import { DeleteSegmentDialog } from "./DeleteSegmentDialog";
import { DuplicateSegmentDialog } from "./DuplicateSegmentDialog";
import { RenameSegmentDialog } from "./RenameSegmentDialog";

type SubmenuItem = {
  iconName: IconName;
  labelKey: string;
  onClick: (segment: CombinedFilterSegment) => void;
  isDestructive?: boolean;
  enabledForSystemSegment?: boolean;
};

interface Props {
  shortLabel?: boolean;
  placeholder?: string;
}

export function FilterSegmentSelect({ shortLabel, placeholder }: Props = {}) {
  const { t } = useLocale();
  const { segments, selectedSegment, setSegmentId, isSegmentEnabled, clearAll, tableIdentifier } =
    useDataTable();
  const isBookings = segmentTableIdentifier(tableIdentifier) === "bookings";
  const [segmentToRename, setSegmentToRename] = useState<FilterSegmentOutput | undefined>();
  const [segmentToDuplicate, setSegmentToDuplicate] = useState<CombinedFilterSegment | undefined>();
  const [segmentToDelete, setSegmentToDelete] = useState<FilterSegmentOutput | undefined>();

  const [open, setOpen] = useState(false);

  const submenuItems: SubmenuItem[] = [
    {
      iconName: "square-pen",
      labelKey: "rename",
      onClick: (segment) => {
        if (segment.type === "system") {
          setSegmentToRename(undefined);
        } else {
          const { type: _type, ...rest } = segment;
          setSegmentToRename(rest);
        }
      },
    },
    {
      iconName: "copy",
      labelKey: "duplicate",
      onClick: (segment) => setSegmentToDuplicate(segment),
      enabledForSystemSegment: true,
    },
    {
      iconName: "trash-2",
      labelKey: "delete",
      onClick: (segment) => {
        if (segment.type === "system") {
          setSegmentToDelete(undefined);
        } else {
          const { type: _type, ...rest } = segment;
          setSegmentToDelete(rest);
        }
      },
      isDestructive: true,
    },
  ];

  const segmentGroups = useMemo(() => {
    const sortFn = (a: CombinedFilterSegment, b: CombinedFilterSegment) => a.name.localeCompare(b.name);

    const systemSegments =
      segments?.filter((s): s is SystemFilterSegmentInternal => s.type === "system") || [];
    const personalSegments =
      segments?.filter((s): s is UserFilterSegment => s.type === "user" && s.scope === "USER") || [];

    const groups: { label: string; segments: CombinedFilterSegment[]; isSystem: boolean }[] = [];

    if (systemSegments.length > 0) {
      groups.push({
        label: t("default"),
        segments: systemSegments.sort(sortFn),
        isSystem: true,
      });
    }

    // Personal segments
    if (personalSegments.length > 0) {
      groups.push({
        label: t("personal"),
        segments: personalSegments.sort(sortFn),
        isSystem: false,
      });
    }

    if (!isBookings) {
      const teams = new Map<string, UserFilterSegment[]>();
      for (const segment of segments) {
        if (segment.type !== "user" || !segment.team) continue;
        const label = segment.team.name;
        teams.set(label, [...(teams.get(label) || []), segment]);
      }
      for (const [label, members] of Array.from(teams.entries()).sort(([a], [b]) => a.localeCompare(b))) {
        groups.push({ label, segments: members.sort(sortFn), isSystem: false });
      }
    }
    return groups;
  }, [segments, t, isBookings]);

  if (!isSegmentEnabled) {
    return (
      <Button color="secondary" StartIcon="list-filter" EndIcon="chevron-down" disabled>
        {t("segment")}
      </Button>
    );
  }

  return (
    <>
      <Dropdown open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            color="secondary"
            StartIcon="list-filter"
            EndIcon={open ? "chevron-up" : "chevron-down"}
            data-testid="filter-segment-select">
            {selectedSegment?.name || placeholder || (shortLabel ? t("saved") : t("saved_filters"))}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuPortal>
          <DropdownMenuContent align="end" className="w-60" data-testid="filter-segment-select-content">
            {segmentGroups.length === 0 && <p className="text-subtle px-3 py-1">{t("no_segments")}</p>}

            {segmentGroups.map((group, index) => (
              <div key={index}>
                {group.label && (
                  <DropdownMenuLabel className={index === 0 ? "" : "mt-2"}>{group.label}</DropdownMenuLabel>
                )}
                {group.segments.map((segment) => {
                  let items: SubmenuItem[] = [];
                  if (segment.type === "system") {
                    items = submenuItems.filter((item) => item.enabledForSystemSegment);
                  } else if (segment.type === "user" && segment.scope === "USER") {
                    items = submenuItems;
                  }

                  return (
                    <DropdownItemWithSubmenu
                      key={segment.id}
                      submenuItems={isBookings ? items : []}
                      segment={segment}
                      onSelect={() => {
                        if (
                          selectedSegment &&
                          selectedSegment.type === segment.type &&
                          selectedSegment.id === segment.id
                        ) {
                          clearAll();
                        } else {
                          if (segment.type === "system") {
                            setSegmentId({ id: segment.id, type: "system" });
                          } else {
                            setSegmentId({ id: segment.id, type: "user" });
                          }
                        }
                      }}>
                      {selectedSegment &&
                        selectedSegment.type === segment.type &&
                        selectedSegment.id === segment.id && <Icon name="check" className="ml-3 h-4 w-4" />}
                      <span className="ml-3">{segment.name}</span>
                    </DropdownItemWithSubmenu>
                  );
                })}
              </div>
            ))}
          </DropdownMenuContent>
        </DropdownMenuPortal>
      </Dropdown>

      {segmentToRename && (
        <RenameSegmentDialog segment={segmentToRename} onClose={() => setSegmentToRename(undefined)} />
      )}

      {segmentToDuplicate && (
        <DuplicateSegmentDialog
          segment={segmentToDuplicate}
          onClose={() => setSegmentToDuplicate(undefined)}
        />
      )}

      {segmentToDelete && (
        <DeleteSegmentDialog segment={segmentToDelete} onClose={() => setSegmentToDelete(undefined)} />
      )}
    </>
  );
}

function DropdownItemWithSubmenu({
  onSelect,
  segment,
  submenuItems,
  children,
}: {
  onSelect: () => void;
  segment: CombinedFilterSegment;
  submenuItems: SubmenuItem[];
  children: React.ReactNode;
}) {
  const { t } = useLocale();
  const [isOpen, setIsOpen] = useState(false);

  return (
    <DropdownMenuItem className="cursor-pointer rounded-lg last-of-type:rounded-b-lg" onSelect={onSelect}>
      <div className="flex items-center">
        {children}
        <div className="grow" />
        {submenuItems.length > 0 && (
          <Dropdown open={isOpen} onOpenChange={setIsOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                StartIcon="ellipsis"
                variant="icon"
                color="minimal"
                className="rounded-full"
                data-testid="filter-segment-select-submenu-button"
                onClick={(event) => {
                  event.preventDefault();
                  setIsOpen((prev) => !prev);
                }}
              />
            </DropdownMenuTrigger>
            <DropdownMenuPortal>
              <DropdownMenuContent
                align="start"
                side="right"
                sideOffset={8}
                data-testid="filter-segment-select-submenu-content">
                {submenuItems.map((item, index) => (
                  <DropdownMenuItem key={index}>
                    <DropdownItem
                      color={item.isDestructive ? "destructive" : undefined}
                      StartIcon={item.iconName}
                      onClick={(event) => {
                        event.preventDefault();
                        item.onClick(segment);
                        setIsOpen(false);
                      }}>
                      {t(item.labelKey)}
                    </DropdownItem>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenuPortal>
          </Dropdown>
        )}
      </div>
    </DropdownMenuItem>
  );
}
