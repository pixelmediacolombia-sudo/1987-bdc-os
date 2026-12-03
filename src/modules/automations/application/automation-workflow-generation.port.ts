export interface AutomationWorkflowGenerationPort {
  generate(prompt: string): Promise<unknown>;
}
