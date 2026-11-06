import type { AunPlugin } from "../src-ts/plugins/aun";

// 模拟 SDK 立即返回，并只等待本次回调接纳的任务，避免测试等待其它 Peer 的长任务。
export async function receiveAunMessage(plugin: AunPlugin, receive: (payload: unknown) => void | Promise<void>, payload: unknown): Promise<void> {
  const pending = (plugin as unknown as { inboundMessages: Set<Promise<void>> }).inboundMessages;
  const previous = new Set(pending);
  const returned = receive(payload);
  const admitted = [...pending].filter(task => !previous.has(task));
  await returned;
  await Promise.all(admitted);
}
