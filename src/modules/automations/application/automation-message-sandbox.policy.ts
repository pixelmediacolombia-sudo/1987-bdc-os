/** Sandbox delivery is a local test facility and is never available in production. */
export function isAutomationMessageSandboxEnabled(nodeEnv: string, requested: boolean): boolean {
  return nodeEnv !== "production" && requested;
}
