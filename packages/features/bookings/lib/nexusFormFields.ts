/** Perguntas que o Nexus grava no tipo de agendamento a partir do formulário dele. */
export const NEXUS_FORM_PREFIX = "nexus-form-";

/**
 * Reserva feita pelo servidor (atendente de IA, equipe, página do Nexus) não manda as respostas:
 * para ela as perguntas do Nexus deixam de ser obrigatórias. Na página pública do motor continuam.
 */
export function relaxNexusFormFields<T extends { name: string; required?: boolean }[] | null>(fields: T): T {
  return (fields?.map((field) =>
    field.name.startsWith(NEXUS_FORM_PREFIX) ? { ...field, required: false } : field
  ) ?? null) as T;
}
