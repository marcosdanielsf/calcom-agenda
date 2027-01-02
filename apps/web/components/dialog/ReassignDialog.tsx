import type { Dispatch, SetStateAction } from "react";
import { useState } from "react";

import { Dialog } from "@calcom/features/components/controlled-dialog";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { trpc } from "@calcom/trpc/react";
import { Button } from "@calcom/ui/components/button";
import { DialogContent, DialogFooter } from "@calcom/ui/components/dialog";
import { showToast } from "@calcom/ui/components/toast";

type ReassignDialogProps = {
  isOpenDialog: boolean;
  setIsOpenDialog: Dispatch<SetStateAction<boolean>>;
  bookingUid: string;
  onChanged?: () => void;
};

export const ReassignDialog = ({
  isOpenDialog,
  setIsOpenDialog,
  bookingUid,
  onChanged,
}: ReassignDialogProps) => {
  const { t } = useLocale();
  const utils = trpc.useUtils();
  const [hostId, setHostId] = useState<number | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const options = trpc.viewer.bookings.reassignOptions.useQuery(
    { uid: bookingUid },
    { enabled: isOpenDialog, gcTime: 0, retry: false }
  );
  const close = async () => {
    const changed = !!failure;
    setIsOpenDialog(false);
    // Refresh only after the message was read: a refetch can unmount this dialog.
    if (changed) {
      await utils.viewer.bookings.invalidate();
      onChanged?.();
    }
  };
  const reassign = trpc.viewer.bookings.reassignByOwner.useMutation({
    onSuccess: async ({ oldEventRemoved }) => {
      if (!oldEventRemoved) {
        setFailure(t("agenda_reassign_old_event_left"));
        return;
      }
      setIsOpenDialog(false);
      showToast(t("agenda_reassign_done"), "success");
      await utils.viewer.bookings.invalidate();
      onChanged?.();
    },
    onError: (error) => setFailure(t(error.message)),
  });
  const message = failure ?? (options.error ? t(options.error.message) : null);

  return (
    <Dialog open={isOpenDialog} onOpenChange={(open) => !open && !reassign.isPending && close()}>
      <DialogContent title={t("reassign")}>
        <div className="space-y-4">
          {options.data && (
            <label className="block">
              {t("agenda_reassign_to")}
              <select
                className="mt-1 w-full rounded-md border border-default bg-default p-2"
                value={hostId ?? ""}
                disabled={reassign.isPending || !!failure}
                onChange={(event) => setHostId(Number(event.target.value) || null)}>
                <option value="">{t("select")}</option>
                {options.data.hosts.map((host) => (
                  <option key={host.id} value={host.id}>
                    {host.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {message && (
            <p role="alert" className="text-error">
              {message}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button type="button" color="minimal" disabled={reassign.isPending} onClick={close}>
            {t("close")}
          </Button>
          <Button
            type="button"
            loading={reassign.isPending}
            disabled={!hostId || !!failure || !options.data}
            onClick={() => {
              if (!hostId || !options.data) return;
              reassign.mutate({ uid: bookingUid, hostId, version: options.data.version });
            }}>
            {t("reassign")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};
