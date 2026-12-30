import type { CombinedFilterSegment } from "@calcom/features/data-table/lib/types";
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

export function DuplicateSegmentDialog({
  segment,
  onClose,
}: {
  segment: CombinedFilterSegment;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const form = useForm<FormValues>({
    defaultValues: {
      name: "",
    },
  });
  const { tableIdentifier, setSegmentId } = useDataTable();
  const utils = trpc.useUtils();

  const createSegment = trpc.viewer.filterSegments.create.useMutation({
    onSuccess: async (savedSegment) => {
      await utils.viewer.filterSegments.list.invalidate({
        tableIdentifier: segmentTableIdentifier(tableIdentifier),
      });
      setSegmentId({ type: "user", id: savedSegment.id }, { ...savedSegment, type: "user" });
      onClose();
    },
    onError: () => showToast(t("error"), "error"),
  });
  const isPending = createSegment.isPending;

  const handleSubmit = (data: FormValues) => {
    if (!segment || !data.name.trim()) {
      return;
    }
    createSegment.mutate({
      tableIdentifier: segmentTableIdentifier(tableIdentifier),
      scope: "USER",
      name: data.name.trim(),
      activeFilters: segment.activeFilters,
      sorting: segment.sorting || [],
      columnVisibility: segment.columnVisibility || {},
      columnSizing: segment.columnSizing || {},
      perPage: segment.perPage,
      searchTerm: segment.searchTerm ?? null,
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
        <DialogHeader title={t("duplicate_segment")} />
        <Form form={form} handleSubmit={handleSubmit}>
          <div className="stack-y-4">
            <TextField
              required
              data-testid="duplicate-segment-name"
              type="text"
              label={t("name")}
              {...form.register("name")}
            />
            <DialogFooter>
              <Button color="minimal" onClick={onClose}>
                {t("cancel")}
              </Button>
              <Button type="submit" loading={isPending}>
                {t("duplicate")}
              </Button>
            </DialogFooter>
          </div>
        </Form>
      </DialogContent>
    </Dialog>
  );
}
