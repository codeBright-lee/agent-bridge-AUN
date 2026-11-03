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
  reply: (text: string, signal?: AbortSignal) => Promise<void>;
  attachments?: AgentAttachment[];
  replyAttachments?: (items: AgentAttachment[], text?: string, signal?: AbortSignal) => Promise<void>;
}

export interface ChannelIngress {
  publish(message: ChannelMessage): Promise<void>;
}
