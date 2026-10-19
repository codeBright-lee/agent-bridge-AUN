export interface AgentRequest {
  task: string;
  sessionId?: string;
  cwd?: string;
  timeoutMs?: number;
}

export interface AgentImage {
  data: Uint8Array;
  contentType: string;
  filename: string;
}

export interface AgentResponse {
  text: string;
  sessionId?: string;
  images?: AgentImage[];
}

export interface SessionControlRequest {
  operation: "new";
  sessionId: string;
  name?: string;
}

export interface Agent {
  readonly name: string;
  send(request: AgentRequest): Promise<AgentResponse>;
}

export class AgentError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AgentError";
  }
}
