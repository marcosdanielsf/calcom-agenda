import { Dialog } from "@calcom/features/components/controlled-dialog";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { HttpError } from "@calcom/lib/http-error";
import { trpc } from "@calcom/trpc/react";
import { Button } from "@calcom/ui/components/button";
import { DialogClose, DialogContent, DialogFooter, DialogTrigger } from "@calcom/ui/components/dialog";
import { Form, InputField } from "@calcom/ui/components/form";
import { showToast } from "@calcom/ui/components/toast";
import { useNexusShell } from "@calcom/web/modules/shell/NexusShell";
import { revalidateAvailabilityList } from "app/(use-page-wrapper)/(main-nav)/availability/actions";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";

export function NewScheduleButton({
  name = "new-schedule",
  fromEventType,
}: {
  name?: string;
  fromEventType?: boolean;
}) {
  const router = useRouter();
  const { t } = useLocale();
  const nexus = useNexusShell() && !fromEventType;

  const form = useForm<{
    name: string;
  }>();
  const { register } = form;
  const utils = trpc.useUtils();

  const createMutation = trpc.viewer.availability.schedule.create.useMutation({
    onSuccess: async ({ schedule }) => {
      await Promise.allSettled([
        revalidateAvailabilityList(),
        utils.viewer.availability.list.invalidate(),
        utils.viewer.me.get.invalidate(),
      ]);
      router.push(`/availability/${schedule.id}${fromEventType ? "?fromEventType=true" : ""}`);
      showToast(t("schedule_created_successfully", { scheduleName: schedule.name }), "success");
    },
    onError: (err) => {
      if (err.data?.code === "UNAUTHORIZED") {
        showToast(t("error_schedule_unauthorized_create"), "error");
        return;
      }
      if (err instanceof HttpError) {
        showToast(`${err.statusCode}: ${err.message}`, "error");
        return;
      }
      showToast(t("something_went_wrong"), "error");
    },
  });

  return (
    <Dialog name={name} clearQueryParamsOnClose={["copy-schedule-id"]}>
      <DialogTrigger asChild>
        <Button variant={nexus ? "button" : "fab"} data-testid={name} StartIcon="plus" size="sm">
          {nexus ? "Crie a programação" : t("new")}
        </Button>
      </DialogTrigger>
      <DialogContent title={t("add_new_schedule")}>
        <Form
          form={form}
          handleSubmit={(values) => {
            if (createMutation.isPending) return;
            createMutation.mutate(values);
          }}>
          <InputField
            label={t("name")}
            type="text"
            id="name"
            required
            placeholder={t("default_schedule_name")}
            {...register("name", {
              setValueAs: (value: unknown) => (typeof value === "string" ? value.trim() : ""),
              required: t("name_required"),
            })}
          />
          <DialogFooter>
            <DialogClose />
            <Button type="submit" loading={createMutation.isPending}>
              {nexus ? t("create") : t("continue")}
            </Button>
          </DialogFooter>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
