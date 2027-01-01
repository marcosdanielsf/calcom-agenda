import type { FilterSegmentOutput } from "@calcom/features/data-table/lib/types";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { trpc } from "@calcom/trpc/react";
import { Button } from "@calcom/ui/components/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader } from "@calcom/ui/components/dialog";
import { Form, TextField } from "@calcom/ui/components/form";
import { showToast } from "@calcom/ui/components/toast";
import { useForm } from "react-hook-form";
import { useDataTable } from "~/data-table/hooks";
import { segmentTableIdentifier } from "../../hooks/useSegments";

type FormValues = {
  name: string;
};

export function RenameSegmentDialog({
  segment,
  onClose,
}: {
  segment: FilterSegmentOutput;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const form = useForm<FormValues>({
    defaultValues: {
      name: segment.name,
    },
  });
  const utils = trpc.useUtils();
  const { tableIdentifier, segmentId, setSegmentId } = useDataTable();

  const updateSegment = trpc.viewer.filterSegments.update.useMutation({
    onSuccess: async (savedSegment) => {
      await utils.viewer.filterSegments.list.invalidate({
        tableIdentifier: segmentTableIdentifier(tableIdentifier),
      });
      if (segmentId?.type === "user" && segmentId.id === savedSegment.id) {
        setSegmentId(segmentId, { ...savedSegment, type: "user" });
      }
      onClose();
    },
    onError: () => showToast(t("error"), "error"),
  });
  const isPending = updateSegment.isPending;

  const handleSubmit = (data: FormValues) => {
    if (!segment || !data.name.trim()) {
      return;
    }
    updateSegment.mutate({
      id: segment.id,
      scope: "USER",
      name: data.name.trim(),
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}>
      <DialogContent>
        <DialogHeader title={t("rename_segment")} />
        <Form form={form} handleSubmit={handleSubmit}>
          <div className="stack-y-4">
            <TextField
              required
              data-testid="rename-segment-name"
              type="text"
              label={t("name")}
              {...form.register("name")}
            />
            <DialogFooter>
              <Button type="submit" loading={isPending}>
                {t("save")}
              </Button>
            </DialogFooter>
          </div>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
