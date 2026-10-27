import { emitKeypressEvents } from "node:readline";

/** 密钥只在交互终端读取，不回显，也不进入 shell 历史。 */
export async function readSecret(prompt: string): Promise<string> {
  const input = process.stdin;
  if (!input.isTTY || !process.stderr.isTTY) throw new Error("密钥需要在交互终端隐藏输入，请直接运行命令或使用网页密码框");
  emitKeypressEvents(input);
  const wasRaw = input.isRaw;
  input.setRawMode(true);
  input.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error?: Error) => {
      input.removeListener("keypress", onKey);
      input.removeListener("end", onEnd);
      input.removeListener("error", onError);
      input.setRawMode(wasRaw);
      input.pause();
      process.stderr.write("\n");
      if (error) reject(error); else resolve(value);
    };
    const onEnd = () => finish(new Error("密钥输入已中断"));
    const onError = () => finish(new Error("无法读取密钥"));
    const onKey = (text: string | undefined, key: { name?: string; ctrl?: boolean; meta?: boolean }) => {
      if (key.ctrl && ["c", "d"].includes(key.name || "")) return onEnd();
      if (key.name === "return" || key.name === "enter") return finish(value.trim() ? undefined : new Error("App Secret 不能为空"));
      if (key.name === "backspace") { value = Array.from(value).slice(0, -1).join(""); return; }
      if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(text)) value += text;
    };
    input.on("keypress", onKey);
    input.once("end", onEnd);
    input.once("error", onError);
    process.stderr.write(`${prompt}（输入不显示）：`);
  });
}
