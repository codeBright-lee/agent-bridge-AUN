import type { AgentImage } from "./agent";

export interface ChannelMessage {
  channel: string;
  peerId: string;
  recipientId?: string;
  chatId?: string;
  messageId?: string;
  text: string;
  threadId?: string;
  agentPlugin?: string;
  reply: (text: string) => Promise<void>;
  replyImages?: (images: AgentImage[], text?: string) => Promise<void>;
}

export interface ChannelIngress {
  publish(message: ChannelMessage): Promise<void>;
}
