import type { Prisma } from "@calcom/prisma/client";

/**
 * Perguntas gravadas em tipo de reunião NOVO: telefone do convidado visível e obrigatório. O dono muda na tela.
 * Fica fora de getBookingFields.ts de propósito: aquela lista também completa tipos que já existem.
 * `guestOnlyRequired` marca que a obrigação vale só para quem marca pela página pública.
 */
export function newEventTypeBookingFields(): Prisma.InputJsonObject[] {
  return [
    {
      defaultLabel: "phone_number",
      type: "phone",
      name: "attendeePhoneNumber",
      required: true,
      hidden: false,
      guestOnlyRequired: true,
      editable: "system-but-optional",
      sources: [{ label: "Default", id: "default", type: "default" }],
    },
  ];
}

/** IA, equipe e API: o campo marcado volta ao padrão antigo (oculto e opcional). Sem a marca, nada muda. */
export function relaxGuestOnlyFields<
  T extends { required?: boolean; hidden?: boolean; guestOnlyRequired?: boolean }[],
>(fields: T): T {
  return fields.map((field) =>
    field.guestOnlyRequired && field.required && !field.hidden
      ? { ...field, required: false, hidden: true }
      : field
  ) as T;
}
