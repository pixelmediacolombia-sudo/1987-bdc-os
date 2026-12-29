export type AssistanceMode = "assisted" | "human";
export type AssistanceBlock = "opt_out" | "human_control" | "conversation_not_open";

export function isExplicitOptOut(value: string): boolean {
  return (
    /^(?:STOP|SALIR|CANCELAR|BAJA|PARAR|UNSUBSCRIBE|QUIT|END)[.!\s]*$/i.test(value.trim()) ||
    /^(?:please\s+)?(?:stop (?:messaging|contacting|texting) me|do not (?:message|contact|text) me|no me (?:escribas|contactes|envíes mensajes)(?: m[aá]s)?|no quiero (?:más )?mensajes)[.!\s]*$/iu.test(
      value.trim(),
    )
  );
}

export function assistanceBlock(input: {
  consentState: string;
  mode: AssistanceMode;
  state: string;
  latestInbound?: string;
}): AssistanceBlock | null {
  if (input.consentState === "denied" || isExplicitOptOut(input.latestInbound ?? ""))
    return "opt_out";
  if (input.mode === "human") return "human_control";
  return input.state !== "open" ? "conversation_not_open" : null;
}

export class AssistanceConflict extends Error {}

export class AssistanceSuppressed extends Error {
  constructor(readonly reason: string) {
    super("Sofia outbound suppressed: " + reason);
    this.name = "AssistanceSuppressed";
  }
}
