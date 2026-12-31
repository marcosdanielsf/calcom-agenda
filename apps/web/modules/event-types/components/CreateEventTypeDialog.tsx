import { Dialog } from "@calcom/features/components/controlled-dialog";
import CreateEventTypeForm from "@calcom/features/eventtypes/components/CreateEventTypeForm";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { MAX_EVENT_DURATION_MINUTES, MAX_SEATS_PER_TIME_SLOT, MIN_EVENT_DURATION_MINUTES } from "@calcom/lib/constants";
import slugify from "@calcom/lib/slugify";
import { useTypedQuery } from "@calcom/lib/hooks/useTypedQuery";
import type { EventType } from "@calcom/prisma/client";
import type { MembershipRole } from "@calcom/prisma/enums";
import { SchedulingType } from "@calcom/prisma/enums";
import { trpc } from "@calcom/trpc/react";
import { Button } from "@calcom/ui/components/button";
import { TextField } from "@calcom/ui/components/form";
import { DialogClose, DialogContent, DialogFooter } from "@calcom/ui/components/dialog";
import { showToast } from "@calcom/ui/components/toast";
import { isValidPhoneNumber } from "libphonenumber-js/max";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { useCreateEventType } from "~/event-types/hooks/useCreateEventType";

type LocalDraftModel = {
  availability(): Promise<string>;
  create(): Promise<{ prompt: (text: string) => Promise<string>; destroy: () => void }>;
};

async function suggestMeeting(request: string) {
  const model = (window as Window & { LanguageModel?: LocalDraftModel }).LanguageModel;
  if (!model || (await model.availability()) !== "available") throw new Error("unavailable");
  const session = await model.create();
  try {
    const response = await session.prompt(
      'Return JSON only, {"title":"short title in the request language","length":30}. ' +
      "Use an integer duration in minutes. Do not include links or markup. Meeting request: " +
      JSON.stringify(request)
    );
    return z.object({
      title: z.string().trim().min(1).max(100).regex(/^[^<>\r\n]+$/),
      length: z.number().int().min(MIN_EVENT_DURATION_MINUTES).max(MAX_EVENT_DURATION_MINUTES),
    }).strict().parse(JSON.parse(response));
  } finally {
    session.destroy();
  }
}

const WEBSITE_URL = process.env.NEXT_PUBLIC_WEBSITE_URL ?? "";

// this describes the uniform data needed to create a new event type on Profile or Team
export interface EventTypeParent {
  teamId: number | null | undefined; // if undefined, then it's a profile
  membershipRole?: MembershipRole | null;
  name?: string | null;
  slug?: string | null;
  image?: string | null;
}

export interface ProfileOption {
  teamId: number | null | undefined;
  label: string | null;
  image: string;
  membershipRole: MembershipRole | null | undefined;
  slug: string | null;
  permissions: {
    canCreateEventType: boolean;
  };
}

const locationFormSchema = z.array(
  z.object({
    locationType: z.string(),
    locationAddress: z.string().optional(),
    displayLocationPublicly: z.boolean().optional(),
    locationPhoneNumber: z
      .string()
      .refine((val) => isValidPhoneNumber(val))
      .optional(),
    locationLink: z.string().url().optional(), // URL validates as new URL() - which requires HTTPS:// In the input field
  })
);

const querySchema = z.object({
  preset: z.string().optional(),
  eventPage: z.string().optional(),
  teamId: z.union([z.string().transform((val) => +val), z.number()]).optional(),
  title: z.string().optional(),
  slug: z.string().optional(),
  length: z.union([z.string().transform((val) => +val), z.number()]).optional(),
  description: z.string().optional(),
  schedulingType: z.nativeEnum(SchedulingType).optional(),
  locations: z
    .string()
    .transform((jsonString) => locationFormSchema.parse(JSON.parse(jsonString)))
    .optional(),
});

export function CreateEventTypeDialog({ profileOptions }: { profileOptions: ProfileOption[] }) {
  const { t } = useLocale();
  const router = useRouter();
  const orgBranding = null;

  const {
    data: { teamId, eventPage: pageSlug, preset },
  } = useTypedQuery(querySchema);
  const isClass = preset === "class" && teamId == null;
  const hostless = preset === "hostless" && teamId == null;
  const ai = preset === "ai" && teamId == null;
  const [request, setRequest] = useState("");
  const [generating, setGenerating] = useState(false);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const [capacity, setCapacity] = useState("2");
  const seats = Number(capacity);
  const invalidCapacity = isClass && (!Number.isInteger(seats) || seats < 2 || seats > MAX_SEATS_PER_TIME_SLOT);

  const teamProfile = profileOptions.find((profile) => profile.teamId === teamId);

  const permissions = teamProfile?.permissions ?? { canCreateEventType: false };

  const onSuccessMutation = (eventType: EventType) => {
    router.replace(`/event-types/${eventType.id}${teamId ? "?tabName=team" : ""}`);
    showToast(
      t("event_type_created_successfully", {
        eventTypeTitle: eventType.title,
      }),
      "success"
    );
  };

  const onErrorMutation = (err: string) => {
    showToast(err, "error");
  };

  const SubmitButton = (isPending: boolean) => {
    return (
      <DialogFooter showDivider>
        <DialogClose />
        <Button type="submit" loading={isPending} disabled={invalidCapacity || generating}>
          {t("continue")}
        </Button>
      </DialogFooter>
    );
  };

  const { form, createMutation, isManagedEventType } = useCreateEventType(onSuccessMutation, onErrorMutation);
  useEffect(() => {
    setRequest("");
    setFailed(false);
    setGenerating(false);
    if (preset && ["personal", "manual", "class", "hostless", "ai"].includes(preset)) {
      setCapacity("2");
      form.reset({ length: preset === "class" ? 60 : preset === "personal" ? 30 : 15 });
    }
    return () => { generation.current++; };
  }, [form, preset]);

  const generate = async () => {
    const run = ++generation.current;
    setGenerating(true);
    setFailed(false);
    try {
      const draft = await suggestMeeting(request.trim());
      if (generation.current !== run) return;
      const slug = slugify(draft.title);
      if (!slug) throw new Error("invalid_slug");
      form.setValue("title", draft.title, { shouldValidate: true });
      form.setValue("slug", slug, { shouldValidate: true });
      form.setValue("length", draft.length, { shouldValidate: true });
    } catch {
      if (generation.current === run) setFailed(true);
    } finally {
      if (generation.current === run) setGenerating(false);
    }
  };

  const urlPrefix = WEBSITE_URL;

  return (
    <Dialog
      name="new"
      clearQueryParamsOnClose={["eventPage", "type", "description", "title", "length", "slug", "locations", "preset"]}>
      <DialogContent
        type="creation"
        enableOverflow
        title={ai ? t("agenda_create_ai") : hostless ? t("agenda_hostless") : teamId ? t("add_new_team_event_type") : isClass ? t("agenda_class") : preset === "personal" ? t("agenda_private_booking") : preset === "manual" ? t("agenda_new_calendar") : t("add_new_event_type")}
        description={t(ai ? "agenda_ai_hint" : hostless ? "agenda_hostless_hint" : isClass ? "agenda_class_hint" : "new_event_type_to_book_description")}>
        {ai && (
          <div className="space-y-2">
            <TextField id="calendar-ai-request" name="calendar-ai-request" label={t("agenda_ai_prompt")} maxLength={600} value={request}
              disabled={generating} onChange={(event) => setRequest(event.currentTarget.value)} />
            <Button type="button" color="secondary" disabled={!request.trim() || generating || createMutation.isPending}
              loading={generating} onClick={generate}>
              {t("agenda_ai_generate")}
            </Button>
            {failed && <p role="alert" className="text-error text-sm">{t("agenda_ai_error")}</p>}
          </div>
        )}
        {teamId ? null : (
          <fieldset disabled={generating} className="min-w-0">
          <CreateEventTypeForm
            urlPrefix={urlPrefix}
            isPending={createMutation.isPending || generating}
            form={form}
            isManagedEventType={isManagedEventType}
            additionalFields={isClass && (
              <div>
                <TextField
                  type="number"
                  min={2}
                  max={MAX_SEATS_PER_TIME_SLOT}
                  required
                  label={t("agenda_class_capacity")}
                  value={capacity}
                  onChange={(e) => setCapacity(e.currentTarget.value)}
                  aria-invalid={invalidCapacity}
                />
                {invalidCapacity && <p role="alert" className="text-sm text-error">
                  {t("agenda_class_range", { max: MAX_SEATS_PER_TIME_SLOT })}
                </p>}
              </div>
            )}
            handleSubmit={(values) => {
              if (invalidCapacity || generating) return;
              if (hostless) return createMutation.mutate({ ...values, hostless: true });
              createMutation.mutate(isClass ? { ...values, seatsPerTimeSlot: seats } : values);
            }}
            SubmitButton={SubmitButton}
            pageSlug={pageSlug}
          />
          </fieldset>
        )}
      </DialogContent>
    </Dialog>
  );
}
