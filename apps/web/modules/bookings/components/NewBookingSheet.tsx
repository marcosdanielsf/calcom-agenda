"use client";
// Criado: 2026-10-13 22:5x BRT. "Novo agendamento" como no Google Agenda: clique na célula vazia da grade
// (ou no botão da barra) abre esta folha com o horário já preenchido; salvar cria a reserva pelo dono.

import dayjs from "@calcom/dayjs";
import { useTimePreferences } from "@calcom/features/bookings/lib/timePreferences";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import { getRecurringFreq } from "@calcom/lib/recurringStrings";
import { trpc } from "@calcom/trpc/react";
import useMeQuery from "@calcom/trpc/react/hooks/useMeQuery";
import type { TCreateByOwnerInputSchema } from "@calcom/trpc/server/routers/viewer/bookings/createByOwner.schema";
import type { RecurringEvent } from "@calcom/types/Calendar";
import { Alert } from "@calcom/ui/components/alert";
import { Button } from "@calcom/ui/components/button";
import { Label, Select, Switch, TextAreaField, TextField } from "@calcom/ui/components/form";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@calcom/ui/components/sheet";
import { showToast } from "@calcom/ui/components/toast";
import { ChevronDownIcon, SearchIcon, UserIcon, XIcon } from "@coss/ui/icons";
import type { FormEvent } from "react";
import { useMemo, useRef, useState } from "react";
import { useNexusContactBooking, useNexusShell } from "~/shell/NexusShell";
import {
  buildBookingWindow,
  describeMutationError,
  E164_PHONE,
  normalizeBrazilPhone,
  splitSlot,
} from "../lib/newBooking";

type NewBookingSheetProps = {
  onBlock?: (start: Date) => void;
  contact?: { name: string; email: string };
  /** Instante inicial sugerido. Null fecha a folha. */
  start: Date | null;
  onClose: () => void;
};

type HostOption = { label: string; value: number; timeZone: string };
type ServiceOption = {
  label: string;
  value: number;
  length: number;
  recurringEvent: RecurringEvent | null;
  hosts: HostOption[];
};

export function NewBookingSheet({ start, contact, onClose, onBlock }: NewBookingSheetProps) {
  return (
    <Sheet
      open={start !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}>
      {/* A chave remonta o formulário a cada abertura: estado limpo, horário novo */}
      {start !== null && (
        <NewBookingForm
          key={start.toISOString()}
          start={start}
          contact={contact}
          onClose={onClose}
          onBlock={onBlock}
        />
      )}
    </Sheet>
  );
}

function NewBookingForm({ start, contact, onClose, onBlock }: NewBookingSheetProps & { start: Date }) {
  const nexus = useNexusShell();
  const { t, i18n } = useLocale();
  const { timezone } = useTimePreferences();
  const user = useMeQuery().data;
  const utils = trpc.useUtils();

  const eventTypesQuery = trpc.viewer.eventTypes.listWithTeam.useQuery();
  const services = useMemo<ServiceOption[]>(
    () =>
      (eventTypesQuery.data ?? [])
        .filter((eventType) => !eventType.team || eventType.gridCollective || eventType.gridHosts.length > 0)
        .map((eventType) => ({
          value: eventType.id,
          label: eventType.gridCollective
            ? `${eventType.title} · ${t("collective")}`
            : eventType.team
              ? `${eventType.title} · ${eventType.team.name}`
              : eventType.title,
          length: eventType.length,
          recurringEvent: eventType.recurringEvent,
          hosts: eventType.gridHosts.map(({ id, label, timeZone }) => ({ value: id, label, timeZone })),
        })),
    [eventTypesQuery.data, t]
  );

  const initial = splitSlot(start, timezone);
  const [serviceId, setServiceId] = useState<number | null>(null);
  const [hostId, setHostId] = useState<number | null>(null);
  const [date, setDate] = useState(initial.date);
  const [time, setTime] = useState(initial.time);
  const [name, setName] = useState(contact?.name ?? "");
  const [email, setEmail] = useState(contact?.email ?? "");
  const [phone, setPhone] = useState("");
  const [notes, setNotes] = useState("");
  const [notifyAttendee, setNotifyAttendee] = useState(true);
  const [repeats, setRepeats] = useState(false);
  const [occurrences, setOccurrences] = useState("2");
  const [seriesRecovery, setSeriesRecovery] = useState<TCreateByOwnerInputSchema | null>(null);
  const seriesRequestId = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picked, setPicked] = useState(Boolean(contact));
  const chooseContact = (next?: NewBookingSheetProps["contact"]) => {
    setName(next?.name ?? "");
    setEmail(next?.email ?? "");
    setPhone("");
    setPicked(Boolean(next));
  };
  const pickContact = useNexusContactBooking(chooseContact);

  const service =
    serviceId === null
      ? (services[0] ?? null)
      : (services.find((option) => option.value === serviceId) ?? null);
  const hosts = service?.hosts ?? [];
  const host = hosts.find((option) => option.value === hostId) ?? (hosts.length === 1 ? hosts[0] : null);
  const recurringEvent = hosts.length === 0 || host ? service?.recurringEvent : null;
  const maxOccurrences = Math.min(30, recurringEvent?.count ?? 0);
  // A duração é a do serviço: o motor recusa qualquer outra (validateEventLength).
  const duration = service?.length ?? 30;
  const bookingWindow = buildBookingWindow({ date, time, durationMinutes: duration, timeZone: timezone });

  const summary = useMemo(() => {
    if (!bookingWindow) return null;
    const startAt = dayjs(bookingWindow.start).tz(timezone);
    const endAt = dayjs(bookingWindow.end).tz(timezone);
    const day = new Intl.DateTimeFormat(i18n.language, {
      weekday: "short",
      day: "numeric",
      month: "short",
      timeZone: timezone,
    }).format(startAt.toDate());
    return `${day}, ${startAt.format("HH:mm")} a ${endAt.format("HH:mm")}`;
  }, [bookingWindow, timezone, i18n.language]);

  const mutation = trpc.viewer.bookings.createByOwner.useMutation({
    onSuccess: async ({ count, seriesState }, submitted) => {
      if (seriesState === "partial" || seriesState === "unverified") {
        setSeriesRecovery(submitted);
        setError(
          seriesState === "partial"
            ? t("agenda_new_booking_recurrence_partial", {
                confirmed: count,
                total: submitted.recurrence?.count,
              })
            : t("agenda_new_booking_recurrence_unverified")
        );
        await utils.viewer.bookings.get.invalidate();
        return;
      }
      showToast(
        count ? t("agenda_new_booking_series_created", { count }) : t("agenda_new_booking_created"),
        "success"
      );
      await utils.viewer.bookings.get.invalidate();
      onClose();
    },
    onError: (mutationError, submitted) => {
      if (
        submitted.recurrence &&
        (!mutationError.data ||
          mutationError.data.code === "INTERNAL_SERVER_ERROR" ||
          mutationError.message === "agenda_new_booking_recurrence_unverified")
      ) {
        setSeriesRecovery(submitted);
        setError(t("agenda_new_booking_recurrence_unverified"));
        void utils.viewer.bookings.get.invalidate();
        return;
      }
      seriesRequestId.current = null;
      setError(describeMutationError(mutationError.message, t));
    },
  });

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!service || seriesRecovery || mutation.isPending) return;
    if (hosts.length > 0 && !host) {
      setError(t("agenda_new_booking_host_unavailable"));
      return;
    }
    if (!bookingWindow) {
      setError(t("agenda_new_booking_invalid_time"));
      return;
    }
    const phoneNumber = normalizeBrazilPhone(phone);
    if (phoneNumber && !E164_PHONE.test(phoneNumber)) {
      setError(t("agenda_new_booking_phone_invalid"));
      return;
    }
    setError(null);
    if (repeats && maxOccurrences >= 2 && !seriesRequestId.current) {
      seriesRequestId.current = crypto.randomUUID();
    }
    mutation.mutate({
      eventTypeId: service.value,
      ...(host ? { hostId: host.value } : {}),
      start: bookingWindow.start,
      end: bookingWindow.end,
      // Horário vem do fuso da grade; o participante fica com o fuso da conta, que é o do e-mail.
      timeZone: user?.timeZone ?? timezone,
      attendee: { name: name.trim(), email: email.trim(), phoneNumber },
      notes: notes.trim() || undefined,
      notifyAttendee: !repeats && notifyAttendee,
      recurrence:
        repeats && maxOccurrences >= 2 && seriesRequestId.current
          ? { count: Number(occurrences), requestId: seriesRequestId.current }
          : undefined,
    });
  };

  const noServices = eventTypesQuery.isFetched && services.length === 0;
  const locked = mutation.isPending || Boolean(seriesRecovery);
  const notification = repeats ? (
    <p className="text-subtle text-sm">{t("agenda_new_booking_series_internal")}</p>
  ) : (
    <Switch
      label={t("agenda_new_booking_notify")}
      data-testid="new-booking-notify"
      checked={notifyAttendee}
      onCheckedChange={setNotifyAttendee}
    />
  );

  return (
    <SheetContent className={nexus ? "nexus-new-booking" : "overflow-y-auto"} data-testid="new-booking-sheet">
      <form onSubmit={submit} className="flex h-full flex-col">
        <SheetHeader className="mt-0 w-full" showCloseButton={!nexus}>
          <SheetTitle className="text-emphasis text-xl font-semibold">
            {nexus ? t("agenda_schedule_appointment") : t("agenda_new_booking")}
          </SheetTitle>
          {nexus ? (
            <button className="booking-close" type="button" aria-label={t("close")} onClick={onClose}>
              <XIcon className="size-5" />
            </button>
          ) : (
            <p className="text-subtle text-sm" data-testid="new-booking-summary">
              {summary ?? t("agenda_new_booking_invalid_time")}
            </p>
          )}
        </SheetHeader>
        {nexus && (
          <div className="booking-modes">
            <span aria-current="page">{t("agenda_appointment")}</span>
            {onBlock && (
              <button
                type="button"
                disabled={locked || !bookingWindow}
                onClick={() => {
                  if (!bookingWindow) return;
                  onBlock(new Date(bookingWindow.start));
                  onClose();
                }}>
                {t("agenda_block_title")}
              </button>
            )}
          </div>
        )}
        <SheetBody className={nexus ? "booking-columns" : "flex flex-col gap-4"}>
          <div className={nexus ? "booking-schedule" : "contents"}>
            {noServices ? (
              <Alert severity="warning" message={t("agenda_new_booking_no_services")} />
            ) : (
              <div>
                <Label htmlFor="new-booking-service">
                  {nexus ? t("calendar") : t("agenda_new_booking_service")}
                </Label>
                <Select<ServiceOption>
                  inputId="new-booking-service"
                  classNamePrefix="booking-select"
                  options={services}
                  value={service}
                  isLoading={eventTypesQuery.isPending}
                  isSearchable={services.length > 6}
                  onChange={(option) => {
                    setServiceId(option?.value ?? null);
                    setHostId(null);
                    setRepeats(false);
                    setOccurrences("2");
                  }}
                  className="w-full"
                  data-testid="new-booking-service"
                />
              </div>
            )}
            {hosts.length > 0 && (
              <div>
                <Label htmlFor="new-booking-host">{t("agenda_new_booking_host")}</Label>
                <Select<HostOption>
                  classNamePrefix="booking-select"
                  inputId="new-booking-host"
                  options={hosts}
                  value={host}
                  isDisabled={mutation.isPending}
                  onChange={(option) => setHostId(option?.value ?? null)}
                  className="w-full"
                />
              </div>
            )}
            {nexus && service && !hosts.length && (
              <div>
                <Label>{t("agenda_new_booking_host")}</Label>
                <div className="booking-value">
                  {eventTypesQuery.data?.find((item) => item.id === service.value)?.gridCollective
                    ? t("collective")
                    : user?.name || user?.email}
                </div>
              </div>
            )}
            <div className={nexus ? "booking-when" : "contents"}>
              {nexus && <Label>{t("agenda_date_time")}</Label>}
              <div className={nexus ? "booking-times" : "contents"}>
                {nexus && (
                  <div>
                    <Label>{t("agenda_slot_zone")}</Label>
                    <div className="booking-value">
                      {bookingWindow ? `GMT${dayjs(bookingWindow.start).tz(timezone).format("Z")} ` : ""}
                      {timezone}
                    </div>
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <TextField
                    name="newBookingDate"
                    label={t("date")}
                    type="date"
                    required
                    value={date}
                    data-testid="new-booking-date"
                    onChange={(event) => setDate(event.target.value)}
                  />
                  <TextField
                    name="newBookingTime"
                    label={t("agenda_new_booking_start_time")}
                    type="time"
                    step={300}
                    required
                    value={time}
                    data-testid="new-booking-time"
                    onChange={(event) => setTime(event.target.value)}
                  />
                </div>
                <p className="text-subtle text-sm" data-testid="new-booking-duration">
                  {nexus && (
                    <span data-testid="new-booking-summary">
                      {summary ?? t("agenda_new_booking_invalid_time")} ·{" "}
                    </span>
                  )}
                  {t("duration")}: {duration} {t("minutes").toLowerCase()}
                </p>
              </div>
            </div>
            {maxOccurrences >= 2 && (
              <Switch label={t("recurring_event")} checked={repeats} onCheckedChange={setRepeats} />
            )}
            {repeats && recurringEvent && maxOccurrences >= 2 && (
              <div>
                <p className="text-subtle mb-2 text-sm">
                  {getRecurringFreq({ t, recurringEvent })} · {host?.timeZone ?? user?.timeZone ?? timezone}
                </p>
                <TextField
                  name="newBookingOccurrences"
                  label={t("agenda_new_booking_occurrences")}
                  hint={t("agenda_new_booking_occurrences_hint", { max: maxOccurrences })}
                  type="number"
                  min={2}
                  max={maxOccurrences}
                  step={1}
                  required
                  value={occurrences}
                  onChange={(event) => setOccurrences(event.target.value)}
                />
              </div>
            )}
          </div>
          <div className={nexus ? "booking-person" : "contents"}>
            {nexus && pickContact && (
              <div className="booking-lookup">
                <div className="flex items-center gap-2 font-medium">
                  <UserIcon className="text-subtle size-5" />
                  <span>
                    {t("agenda_select_contact")} <span className="text-error">*</span>
                  </span>
                </div>
                <button
                  type="button"
                  disabled={locked}
                  onClick={pickContact}
                  data-testid="new-booking-lookup">
                  <SearchIcon className="size-4 shrink-0" />
                  <span>{t("agenda_search_contact")}</span>
                  <ChevronDownIcon className="ml-auto size-4 shrink-0" />
                </button>
                {picked && (
                  <button
                    type="button"
                    disabled={locked}
                    className="text-brand-default"
                    onClick={() => chooseContact()}>
                    {t("agenda_clear_contact")}
                  </button>
                )}
              </div>
            )}
            <TextField
              name="newBookingName"
              label={t("agenda_new_booking_client_name")}
              required
              autoComplete="off"
              value={name}
              data-testid="new-booking-name"
              onChange={(event) => setName(event.target.value)}
            />
            <TextField
              name="newBookingEmail"
              label={t("agenda_new_booking_client_email")}
              type="email"
              required
              autoComplete="off"
              value={email}
              data-testid="new-booking-email"
              readOnly={picked}
              onChange={(event) => setEmail(event.target.value)}
            />
            <TextField
              name="newBookingPhone"
              label={t("agenda_new_booking_client_phone")}
              hint={t("agenda_new_booking_client_phone_hint")}
              type="tel"
              autoComplete="off"
              value={phone}
              data-testid="new-booking-phone"
              onChange={(event) => setPhone(event.target.value)}
            />
            <TextAreaField
              name="newBookingNotes"
              label={t("additional_notes")}
              rows={3}
              value={notes}
              data-testid="new-booking-notes"
              onChange={(event) => setNotes(event.target.value)}
            />
          </div>
          {!nexus && notification}
        </SheetBody>
        {error && (
          <div data-testid="new-booking-error">
            <Alert severity="error" message={error} />
          </div>
        )}
        <SheetFooter
          className={
            nexus ? "booking-footer" : "bg-muted border-subtle -mx-4 mt-auto border-t pt-0 sm:-mx-6"
          }>
          {nexus && notification}
          <div
            className={
              nexus ? "booking-actions" : "flex w-full items-center justify-end gap-2 px-4 pb-4 pt-4"
            }>
            <Button
              type="button"
              color={nexus ? "secondary" : "minimal"}
              onClick={onClose}
              data-testid="new-booking-cancel">
              {t("cancel")}
            </Button>
            {seriesRecovery?.recurrence ? (
              <Button
                type="button"
                color="primary"
                loading={mutation.isPending}
                onClick={() => {
                  if (!seriesRecovery.recurrence) return;
                  mutation.mutate({
                    ...seriesRecovery,
                    recurrence: { ...seriesRecovery.recurrence, reconcileOnly: true },
                  });
                }}>
                {t("agenda_new_booking_recurrence_verify")}
              </Button>
            ) : (
              <Button
                type="submit"
                color="primary"
                loading={mutation.isPending}
                disabled={!service || !bookingWindow || (hosts.length > 0 && !host)}
                data-testid="new-booking-submit">
                {nexus ? t("agenda_schedule_appointment") : t("agenda_new_booking_save")}
              </Button>
            )}
          </div>
        </SheetFooter>
      </form>
    </SheetContent>
  );
}
