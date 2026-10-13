export interface ChannelMessage {
  channel: string;
  peerId: string;
  messageId?: string;
  text: string;
  threadId?: string;
  reply: (text: string) => Promise<void>;
}

export interface ChannelIngress {
  publish(message: ChannelMessage): Promise<void>;
}
