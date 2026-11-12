import type { AgentAttachment } from "./agent";

export interface ChannelMessage {
  channel: string;
  peerId: string;
  recipientId?: string;
  chatId?: string;
  messageId?: string;
  traceId?: string;
  text: string;
  threadId?: string;
  agentPlugin?: string;
  /** 仅取消该消息所属来源的执行批次。 */
  signal?: AbortSignal;
  /** 由可信通道提供，核心准入检查后清理同来源旧队列。 */
  cancelPending?: () => boolean | void;
  reply: (text: string, signal?: AbortSignal) => Promise<void>;
  attachments?: AgentAttachment[];
  replyAttachments?: (items: AgentAttachment[], text?: string, signal?: AbortSignal) => Promise<void>;
}

export interface ChannelIngress {
  publish(message: ChannelMessage): Promise<void>;
}
