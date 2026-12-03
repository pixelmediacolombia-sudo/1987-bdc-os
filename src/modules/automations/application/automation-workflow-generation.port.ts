export interface AutomationWorkflowGenerationPort {
  generate(prompt: string, validationFeedback?: string): Promise<unknown>;
}
