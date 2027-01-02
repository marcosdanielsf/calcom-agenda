"use client";
// Criado: 2026-10-13 22:5x BRT. "Novo agendamento" como no Google Agenda: clique na célula vazia da grade
// (ou no botão da barra) abre esta folha com o horário já preenchido; salvar cria a reserva pelo dono.

import { useFlags } from "~/feature-flags/hooks/useFlags";
import dayjs from "@calcom/dayjs";
import { useTimePreferences } from "@calcom/features/bookings/lib/timePreferences";
import { useLocale } from "@calcom/lib/hooks/useLocale";
import {
  GRID_SERIES_FREQUENCIES,
  type GridSeriesFrequency,
  gridSeriesMonthWeek,
} from "@calcom/lib/parse-dates";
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
import type { FormEvent } from "react";
import { useMemo, useRef, useState } from "react";
import {
  buildBookingWindow,
  describeMutationError,
  E164_PHONE,
  normalizeBrazilPhone,
  splitSlot,
} from "../lib/newBooking";

type NewBookingSheetProps = {
  contact?: { name: string; email: string };
  /** Instante inicial sugerido. Null fecha a folha. */
  start: Date | null;
  onClose: () => void;
};

type HostOption = { label: string; value: number; timeZone: string };
type RepeatOption = { label: string; value: GridSeriesFrequency | "none" };
type ServiceOption = {
  label: string;
  value: number;
  length: number;
  recurringEvent: RecurringEvent | null;
  collective: boolean;
  seriesAllowed: boolean;
  repeatEnabled: boolean;
  firstLocation: string | null;
  hosts: HostOption[];
};

export function NewBookingSheet({ start, contact, onClose }: NewBookingSheetProps) {
  return (
    <Sheet
      open={start !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}>
      {/* A chave remonta o formulário a cada abertura: estado limpo, horário novo */}
      {start !== null && (
        <NewBookingForm key={start.toISOString()} start={start} contact={contact} onClose={onClose} />
      )}
    </Sheet>
  );
}

function NewBookingForm({ start, contact, onClose }: NewBookingSheetProps & { start: Date }) {
  const { t, i18n } = useLocale();
  const { timezone } = useTimePreferences();
  const user = useMeQuery().data;
  const utils = trpc.useUtils();
  const { emails: emailsDisabled } = useFlags();

  const eventTypesQuery = trpc.viewer.eventTypes.listWithTeam.useQuery();
  const services = useMemo<ServiceOption[]>(
    () =>
      (eventTypesQuery.data ?? [])
        .filter(
          (eventType) =>
            !eventType.bookingPaused &&
            (!eventType.team || eventType.gridCollective || eventType.gridHosts.length > 0)
        )
        .map((eventType) => ({
          value: eventType.id,
          label: eventType.gridCollective
            ? `${eventType.title} · ${t("collective")}`
            : eventType.team
              ? `${eventType.title} · ${eventType.team.name}`
              : eventType.title,
          length: eventType.length,
          recurringEvent: eventType.recurringEvent,
          collective: !!eventType.gridCollective,
          seriesAllowed: eventType.seriesAllowed,
          repeatEnabled: eventType.repeatEnabled,
          firstLocation: eventType.firstLocation,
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
  const [frequency, setFrequency] = useState<RepeatOption["value"]>("none");
  const [typeRepeats, setTypeRepeats] = useState(false);
  const [occurrences, setOccurrences] = useState("2");
  const [seriesRecovery, setSeriesRecovery] = useState<TCreateByOwnerInputSchema | null>(null);
  const seriesRequestId = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const service =
    serviceId === null
      ? (services[0] ?? null)
      : (services.find((option) => option.value === serviceId) ?? null);
  const hosts = service?.hosts ?? [];
  const host = hosts.find((option) => option.value === hostId) ?? (hosts.length === 1 ? hosts[0] : null);
  // Sem a trava ligada no servidor, só existe a série pela configuração do tipo, como antes.
  const repeatEnabled = !!service?.repeatEnabled;
  const typeRecurrence = hosts.length === 0 || host ? service?.recurringEvent : null;
  // Teto da série: o do tipo de agendamento, se houver; senão 30.
  const maxOccurrences = repeatEnabled
    ? Math.min(30, service?.recurringEvent?.count || 30)
    : Math.min(30, typeRecurrence?.count ?? 0);
  const canRepeat =
    repeatEnabled && !!service && !service.collective && service.seriesAllowed && maxOccurrences >= 2;
  // A duração é a do serviço: o motor recusa qualquer outra (validateEventLength).
  const duration = service?.length ?? 30;
  const bookingWindow = buildBookingWindow({ date, time, durationMinutes: duration, timeZone: timezone });

  // A série anda no fuso de quem atende: os nomes dos dias seguem o mesmo fuso do servidor.
  const seriesTimeZone = host?.timeZone ?? user?.timeZone ?? timezone;
  const repeatOptions = useMemo<RepeatOption[]>(() => {
    const none: RepeatOption = { value: "none", label: t("agenda_repeat_none") };
    if (!bookingWindow) return [none];
    const local = dayjs(bookingWindow.start).tz(seriesTimeZone);
    const format = (options: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat(i18n.language, { ...options, timeZone: seriesTimeZone }).format(local.toDate());
    const weekday = format({ weekday: "long" });
    const week = gridSeriesMonthWeek(bookingWindow.start, seriesTimeZone);
    const labels: Record<GridSeriesFrequency, string> = {
      daily: t("agenda_repeat_daily"),
      weekly: t("agenda_repeat_weekly", { weekday }),
      monthly:
        week === -1
          ? t("agenda_repeat_monthly_last", { weekday })
          : t("agenda_repeat_monthly_nth", { weekday, week }),
      yearly: t("agenda_repeat_yearly", { date: format({ day: "numeric", month: "long" }) }),
      weekdays: t("agenda_repeat_weekdays"),
    };
    // "Todos os dias úteis" só vale com a primeira data em dia útil; se já estava escolhido, fica e a tela avisa.
    const weekend = local.day() === 0 || local.day() === 6;
    // Tipo com intervalo próprio (quinzenal) só repete na mesma frequência e no mesmo passo.
    const interval = service?.recurringEvent?.interval ?? 1;
    const typeFreq = service?.recurringEvent?.freq;
    const freqOf: Partial<Record<GridSeriesFrequency, number>> = { yearly: 0, monthly: 1, weekly: 2, daily: 3 };
    return [
      none,
      ...GRID_SERIES_FREQUENCIES.filter(
        (value) =>
          (interval <= 1 || freqOf[value] === Number(typeFreq)) &&
          (value !== "weekdays" || !weekend || frequency === "weekdays")
      ).map((value) => ({
        value,
        label: interval > 1 ? `${labels[value]} (${t("agenda_repeat_interval", { interval })})` : labels[value],
      })),
    ];
  }, [bookingWindow, seriesTimeZone, i18n.language, t, service, frequency]);
  const repeatOption =
    (canRepeat && repeatOptions.find((option) => option.value === frequency)) || repeatOptions[0];
  const repeatFrequency = repeatOption.value === "none" ? null : repeatOption.value;
  const seriesByType = !repeatEnabled && typeRepeats && maxOccurrences >= 2;
  const repeats = repeatFrequency !== null || seriesByType;
  const firstDay = bookingWindow ? dayjs(bookingWindow.start).tz(seriesTimeZone).day() : null;
  const weekdaysOnWeekend = repeatFrequency === "weekdays" && (firstDay === 0 || firstDay === 6);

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
    onSuccess: async ({ count, seriesState, conflicts, notified }, submitted) => {
      if (seriesState === "conflict") {
        seriesRequestId.current = null;
        setSeriesRecovery(null);
        const format = new Intl.DateTimeFormat(i18n.language, {
          weekday: "short",
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          timeZone: timezone,
        });
        const dates = (conflicts ?? []).map((date) => format.format(new Date(date))).join("; ");
        setError(t("agenda_new_booking_recurrence_conflicts", { dates }));
        return;
      }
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
      if (notified === false) {
        showToast(t("agenda_new_booking_series_not_notified", { count }), "warning");
      } else {
        showToast(
          count ? t("agenda_new_booking_series_created", { count }) : t("agenda_new_booking_created"),
          "success"
        );
      }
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
      setSeriesRecovery(null);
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
    if (weekdaysOnWeekend) {
      setError(t("agenda_repeat_weekdays_weekend"));
      return;
    }
    setError(null);
    if (repeats && !seriesRequestId.current) {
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
      notifyAttendee: seriesByType ? false : notifyAttendee,
      recurrence:
        repeats && seriesRequestId.current
          ? {
              count: Number(occurrences),
              requestId: seriesRequestId.current,
              ...(repeatFrequency ? { frequency: repeatFrequency } : {}),
            }
          : undefined,
    });
  };

  const noServices = eventTypesQuery.isFetched && services.length === 0;

  return (
    <SheetContent className="overflow-y-auto" data-testid="new-booking-sheet">
      <form onSubmit={submit} className="flex h-full flex-col">
        <SheetHeader className="mt-0 w-full">
          <SheetTitle className="text-emphasis text-xl font-semibold">{t("agenda_new_booking")}</SheetTitle>
          <p className="text-subtle text-sm" data-testid="new-booking-summary">
            {summary ?? t("agenda_new_booking_invalid_time")}
          </p>
        </SheetHeader>
        <SheetBody className="flex flex-col gap-4">
          {noServices ? (
            <Alert severity="warning" message={t("agenda_new_booking_no_services")} />
          ) : (
            <div>
              <Label>{t("agenda_new_booking_service")}</Label>
              <Select<ServiceOption>
                options={services}
                value={service}
                isLoading={eventTypesQuery.isPending}
                isSearchable={services.length > 6}
                onChange={(option) => {
                  setServiceId(option?.value ?? null);
                  setHostId(null);
                  setFrequency("none");
                  setTypeRepeats(false);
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
                inputId="new-booking-host"
                options={hosts}
                value={host}
                isDisabled={mutation.isPending}
                onChange={(option) => setHostId(option?.value ?? null)}
                className="w-full"
              />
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
            {t("duration")}: {duration} {t("minutes").toLowerCase()}
          </p>
          {repeatEnabled && service && !service.collective && !service.seriesAllowed && (
            <p className="text-subtle text-sm">{t("agenda_repeat_blocked_type")}</p>
          )}
          {canRepeat && (
            <div>
              <Label htmlFor="new-booking-repeat">{t("agenda_repeat")}</Label>
              <Select<RepeatOption>
                inputId="new-booking-repeat"
                options={repeatOptions}
                value={repeatOption}
                isSearchable={false}
                isDisabled={mutation.isPending || !!seriesRecovery}
                onChange={(option) => setFrequency(option?.value ?? "none")}
                className="w-full"
                data-testid="new-booking-repeat"
              />
            </div>
          )}
          {!repeatEnabled && maxOccurrences >= 2 && (
            <Switch label={t("recurring_event")} checked={typeRepeats} onCheckedChange={setTypeRepeats} />
          )}
          {seriesByType && typeRecurrence && (
            <p className="text-subtle text-sm">
              {getRecurringFreq({ t, recurringEvent: typeRecurrence })} · {seriesTimeZone}
            </p>
          )}
          {repeats && (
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
            readOnly={Boolean(contact)}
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
          {weekdaysOnWeekend && <Alert severity="warning" message={t("agenda_repeat_weekdays_weekend")} />}
          {repeats && (
            <p className="text-subtle text-sm">
              {t(seriesByType ? "agenda_new_booking_series_internal" : "agenda_series_internal_team")}
            </p>
          )}
          {repeatFrequency && service?.firstLocation?.startsWith("integrations:") && (
            <Alert severity="warning" message={t("agenda_series_notice_video")} />
          )}
          {!emailsDisabled && repeatFrequency && notifyAttendee && service && !service.firstLocation?.startsWith("integrations:") && (
            <p className="text-subtle text-sm">
              {t(service.firstLocation ? "agenda_series_notice_email" : "agenda_series_notice_maybe")}
            </p>
          )}
          {emailsDisabled && <p className="text-subtle text-sm">{t("nexus_email_off_notice")}</p>}
          {!emailsDisabled && !seriesByType && (
            <Switch
              label={t("agenda_new_booking_notify")}
              data-testid="new-booking-notify"
              checked={notifyAttendee}
              onCheckedChange={setNotifyAttendee}
            />
          )}
          {error && (
            <div data-testid="new-booking-error">
              <Alert severity="error" message={error} />
            </div>
          )}
        </SheetBody>
        <SheetFooter className="bg-muted border-subtle -mx-4 mt-auto border-t pt-0 sm:-mx-6">
          <div className="flex w-full items-center justify-end gap-2 px-4 pb-4 pt-4">
            <Button type="button" color="minimal" onClick={onClose} data-testid="new-booking-cancel">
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
                disabled={!service || !bookingWindow || weekdaysOnWeekend || (hosts.length > 0 && !host)}
                data-testid="new-booking-submit">
                {t("agenda_new_booking_save")}
              </Button>
            )}
          </div>
        </SheetFooter>
      </form>
    </SheetContent>
  );
}
