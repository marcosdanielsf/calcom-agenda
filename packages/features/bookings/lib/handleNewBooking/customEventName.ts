// Titulo escolhido pelo Nexus: vira o nome do evento como foi escrito. O nome do evento e um modelo (chaves viram campos),
// entao chaves sao removidas; quebra de linha e controle viram espaco; o teto e o do campo (200).
export const MAX_CUSTOM_EVENT_NAME = 200;

export function customEventName(raw: string): string {
  return Array.from(raw)
    .map((ch) => {
      const code = ch.charCodeAt(0);
      return code < 32 || code === 127 ? " " : ch;
    })
    .join("")
    .replace(/[{}]/g, "")
    .trim()
    .slice(0, MAX_CUSTOM_EVENT_NAME);
}
