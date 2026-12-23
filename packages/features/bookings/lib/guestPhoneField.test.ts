import { describe, expect, it } from "vitest";
import { eventTypeBookingFields } from "@calcom/prisma/zod-utils";

import { newEventTypeBookingFields, relaxGuestOnlyFields } from "./guestPhoneField";

type Field = { name: string; required?: boolean; hidden?: boolean; guestOnlyRequired?: boolean };

describe("telefone do convidado: tipo novo x tipo existente", () => {
  const novo = newEventTypeBookingFields() as unknown as Field[];

  it("tipo novo nasce com telefone visível e obrigatório para o convidado", () => {
    expect(novo).toEqual([
      expect.objectContaining({ name: "attendeePhoneNumber", required: true, hidden: false }),
    ]);
  });

  it("IA, equipe e API marcam tipo novo sem telefone", () => {
    expect(relaxGuestOnlyFields(novo)[0]).toMatchObject({ required: false, hidden: true });
  });

  it("tipo existente não muda, com o telefone oculto ou exigido pelo dono", () => {
    const existentes: Field[] = [
      { name: "attendeePhoneNumber", required: false, hidden: true },
      { name: "attendeePhoneNumber", required: true, hidden: false },
    ];
    expect(relaxGuestOnlyFields(existentes)).toEqual(existentes);
  });

  it("escolha do dono em tipo novo é respeitada", () => {
    const opcional: Field[] = [{ ...novo[0], required: false }];
    expect(relaxGuestOnlyFields(opcional)).toEqual(opcional);
  });

  it("salvou o rótulo, a equipe ainda marca sem telefone", () => {
    // O formulário e o update do tipo validam com este schema: a marca não pode ser descartada.
    const salvo = eventTypeBookingFields.parse([{ ...novo[0], label: "WhatsApp" }]);
    expect(salvo[0]).toMatchObject({ label: "WhatsApp", guestOnlyRequired: true });
    expect(relaxGuestOnlyFields(salvo)[0]).toMatchObject({ required: false, hidden: true });
  });

  it("com endereço pedido o telefone vale para todos; sem ele, volta a valer a marca", () => {
    const endereco: Field = { name: "serviceAddress", required: true, hidden: false };
    expect(relaxGuestOnlyFields([...novo, endereco])).toEqual([...novo, endereco]);
    expect(relaxGuestOnlyFields(novo)[0]).toMatchObject({ required: false, hidden: true });
  });
});
