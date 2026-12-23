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

/**
 * IA, equipe e API: o campo marcado volta ao padrão antigo (oculto e opcional). Sem a marca, nada muda.
 * Com endereço de atendimento pedido, o telefone vale para todos os canais.
 */
export function relaxGuestOnlyFields<
  T extends { name?: string; required?: boolean; hidden?: boolean; guestOnlyRequired?: boolean }[],
>(fields: T): T {
  if (fields.some((field) => field.name === "serviceAddress" && field.required && !field.hidden)) return fields;
  return fields.map((field) =>
    field.guestOnlyRequired && field.required && !field.hidden
      ? { ...field, required: false, hidden: true }
      : field
  ) as T;
}

/** O dono salvou a pergunta: a escolha dele passa a valer em todos os canais. */
export function dropGuestOnlyMark<T extends { guestOnlyRequired?: boolean }>(field: T): T {
  const { guestOnlyRequired: _mark, ...rest } = field;
  return rest as T;
}
