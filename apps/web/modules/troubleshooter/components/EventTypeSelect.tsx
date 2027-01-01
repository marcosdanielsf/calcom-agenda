import { getQueryParam } from "@calcom/features/bookings/Booker/utils/query-param";
import { EventTypeSelectComponent } from "@calcom/features/troubleshooter/components/EventTypeSelectComponent";
import { useTroubleshooterStore } from "@calcom/features/troubleshooter/store";
import { trpc } from "@calcom/trpc/react";
import { useEffect } from "react";

export { EventTypeSelectComponent };

export function EventTypeSelect(): JSX.Element {
  const { data: eventTypes, isPending } = trpc.viewer.eventTypes.listWithTeam.useQuery();
  const setEvent = useTroubleshooterStore((state) => state.setEvent);
  const active = eventTypes?.filter((event) => !event.bookingPaused) ?? [];

  useEffect(() => {
    const requestedId = Number(getQueryParam("eventTypeId"));
    if (!eventTypes?.some((event) => event.id === requestedId && event.bookingPaused)) return;
    const first = eventTypes.find((event) => !event.bookingPaused);
    if (first) {
      setEvent({
        id: first.id,
        slug: first.slug,
        duration: first.length,
        teamId: first.team?.id,
        username: first.username,
      });
    }
  }, [eventTypes, setEvent]);

  return <EventTypeSelectComponent eventTypes={active} isPending={isPending} />;
}
