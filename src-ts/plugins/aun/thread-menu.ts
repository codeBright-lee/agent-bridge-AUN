import { AunThreadService } from "./thread-service";
import { AunThreadError, mainTopicId, topicStatus, type ThreadContext, type ThreadOperation } from "./thread-types";

/** 直接生成现有 Android DTO；CLI 仅作受限 argv 适配，不启动外部进程。 */
export async function threadMenu(service: AunThreadService, request: Record<string, any>, context: ThreadContext, operation: ThreadOperation): Promise<unknown> {
  const args = request.args ?? {}, name = request.name ?? String(request.cmd ?? "").replace(/^\//, "");
  try {
    if (name === "cli") {
      if (request.type !== "menu.action" || request.action !== "exec" || !Array.isArray(args.argv)
        || args.argv[0] !== "thread" || !args.argv.every((v: unknown) => typeof v === "string")) throw new AunThreadError("INVALID_ARGS", "需要受限的 thread 摘要 argv");
      const started = Date.now();
      const data = await service.execute(args.argv.slice(1), context, true, operation);
      return { exitCode: 0, stdout: `${JSON.stringify(data)}\n`, stderr: "", durationMs: Date.now() - started };
    }
    if (name !== "topic") throw new AunThreadError("NOT_SUPPORTED", "不支持此话题菜单");
    const target = typeof args.target === "string" ? args.target.trim() : "";
    if (request.type === "menu.options") return await service.options(context, args, operation);
    if (request.type === "menu.action" && request.action === "fork") {
      if (typeof args.targetThreadId !== "string" || !args.targetThreadId.trim()) throw new AunThreadError("MISSING_VALUE", "缺少 args.targetThreadId");
      if (args.targetThreadId.length > 512 || /[\u0000-\u001f\u007f]/.test(args.targetThreadId)) throw new AunThreadError("INVALID_ARGS", "args.targetThreadId 无效");
      if (typeof args.sourceAssistantMessageId !== "string" || !args.sourceAssistantMessageId.trim()) throw new AunThreadError("MISSING_VALUE", "缺少 args.sourceAssistantMessageId");
      let existing = false;
      try { await service.query(context, args.targetThreadId); existing = true; }
      catch (error) { if (!(error instanceof AunThreadError) || error.code !== "TOPIC_NOT_FOUND") throw error; }
      if (existing) throw new AunThreadError("CONFLICT", "目标话题已存在");
      const source = await service.query(context, String(args.sourceThreadId || (context.peer ? mainTopicId(context.self, context.peer) : "current")));
      if (!source.agentSessionId) throw new AunThreadError("INVALID_STATE", "来源会话暂无对话历史");
      throw new AunThreadError("NOT_SUPPORTED", "现有关联后端未提供原生历史分叉接口");
    }
    if (!target) throw new AunThreadError("MISSING_VALUE", "缺少 args.target");
    if (request.type === "menu.query") return await service.query(context, target, args.view);
    if (request.type !== "menu.action") throw new AunThreadError("NOT_SUPPORTED", "不支持此话题菜单请求");
    if (request.action === "delete") return await service.remove(context, target, false, operation);
    let record;
    if (request.action === "rename") record = await service.rename(context, target, args.name, operation);
    else if (request.action === "status") record = await service.setField(context, target, "topicStatus", args.topicStatus, operation);
    else if (request.action === "label") {
      if (!Object.hasOwn(args, "label") && !Object.hasOwn(args, "lable")) throw new AunThreadError("MISSING_VALUE", "缺少 args.label");
      record = await service.setField(context, target, "label", Object.hasOwn(args, "label") ? args.label : args.lable, operation);
    } else throw new AunThreadError("NOT_SUPPORTED", "不支持此话题动作");
    return { action: request.action, success: true, topic: { threadId: record.threadId, name: record.name,
      nameUpdatedAt: record.nameUpdatedAt, label: record.label, topicStatus: topicStatus(record.topicStatus) } };
  } catch (error) {
    if (error instanceof AunThreadError && error.code === "TOPIC_NOT_FOUND") throw new AunThreadError("NOT_FOUND", error.message);
    throw error;
  }
}
