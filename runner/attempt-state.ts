/** Mutable state shared by one worker attempt and its event handler. */
export interface AttemptState {
  resolved: boolean;
  receivedFirstEvent: boolean;
  agentSettled: boolean;
  backgroundJobs?: number;
  epoch?: number;
  confirming?: boolean;
  waitingForChildren?: boolean;
  startupTimedOut: boolean;
  wasAborted: boolean;
  forcedExitCode?: number;
  lastNestedProgressSignature?: string;
  activeToolCallIds: Set<string>;
  /** Each completion removes itself and clears its acknowledgment timer. */
  pendingSteeringRequests?: Map<string, (accepted: boolean) => void>;
  /** Non-prompt commands, such as a model switch, completed by Pi's response of the same type. */
  pendingWorkerCommands?: Map<string, { type: string; complete: (accepted: boolean) => void }>;
  /** A settlement seen before steering preflight has answered. */
  pendingAgentSettled?: boolean;
  stopping?: boolean;
  startupTimer?: ReturnType<typeof setTimeout>;
  killTimer?: ReturnType<typeof setTimeout>;
}
