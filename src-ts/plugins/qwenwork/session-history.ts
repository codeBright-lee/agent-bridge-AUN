import type {
  SessionHistoryProvider,
  SessionHistoryQuery,
  SessionHistoryReadQuery,
  SessionHistoryUnsupported,
} from "../../session-history";

export interface QwenworkSessionHistoryOptions {
  scope: string;
  unavailableReason: () => string;
}

export class QwenworkSessionHistoryProvider implements SessionHistoryProvider {
  readonly mode = "unsupported" as const;
  readonly scope: string;
  readonly limitation = "千问办公客户端未提供经过验证的只读会话枚举或读取接口，暂不支持原生历史读取。";
  private readonly unavailableReason: QwenworkSessionHistoryOptions["unavailableReason"];

  constructor(options: QwenworkSessionHistoryOptions) {
    this.scope = options.scope;
    this.unavailableReason = options.unavailableReason;
  }

  async listSessions(_query: SessionHistoryQuery): Promise<SessionHistoryUnsupported> {
    return { supported: false, reason: this.unavailableReason() };
  }

  async readSession(_query: SessionHistoryReadQuery): Promise<SessionHistoryUnsupported> {
    return { supported: false, reason: this.unavailableReason() };
  }
}
