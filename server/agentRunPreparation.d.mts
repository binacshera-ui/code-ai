export interface AgentRunPreparation {
  signal: AbortSignal;
  check(): void;
  cancel(): void;
  wait<T>(operation: () => T | Promise<T>, discardLate?: (value: T) => unknown): Promise<T>;
  release(): void;
}

export function beginAgentRunPreparation(runId: string, cancelledError: () => Error): AgentRunPreparation;
export function agentRunPreparation(runId?: string): AgentRunPreparation | undefined;
export function cancelAgentRunPreparation(runId: string): boolean;
