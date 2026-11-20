import { isValidAid } from "../../aid-pattern";
import type { LayoutDiagnostic, LayoutRelease } from "../../desktop-layouts/profile";
import { AunFsError, readPublicAunFsBytes } from "./fs";

// 独立 AUN 包不依赖宿主布局解析器；读取上限通过回归测试与共享协议保持一致。
const MAX_LAYOUT_INDEX_BYTES = 128 * 1024;
const MAX_LAYOUT_PROFILE_BYTES = 64 * 1024;

export interface AunDesktopLayoutsPort {
  readPublic(publisherAid: string, path: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
  publish(publisherAid: string, release: LayoutRelease, signal?: AbortSignal): Promise<void>;
  notify(diagnostic: LayoutDiagnostic, signal?: AbortSignal): Promise<{ requestId: string; status: string }>;
  queryNotification(requestId: string, signal?: AbortSignal): Promise<{ requestId: string; status: string }>;
}
export const DESKTOP_LAYOUT_INDEX_PATH = "/bridge/desktop-layouts/v1/index.json";
const profilePath = /^\/bridge\/desktop-layouts\/v1\/(qwenwork|workbuddy|doubao|dsh|zcode|chatgpt)\/[A-Za-z0-9][A-Za-z0-9._+-]{0,127}\/r[1-9][0-9]*\/layout\.json$/;

function checkRead(publisherAid: string, path: string, maxBytes: number): void {
  if (!isValidAid(publisherAid)) throw new AunFsError("INVALID_REQUEST", "桌面布局发布者 AID 无效");
  const index = path === DESKTOP_LAYOUT_INDEX_PATH;
  const profile = profilePath.test(path);
  if (!index && !profile) throw new AunFsError("INVALID_PATH", "桌面布局读取路径不在固定目录内");
  const expectedLimit = index ? MAX_LAYOUT_INDEX_BYTES : MAX_LAYOUT_PROFILE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > expectedLimit) throw new AunFsError("INVALID_REQUEST", "桌面布局读取预算超出允许范围");
}

function unavailable(signal?: AbortSignal): AunFsError {
  if (signal?.aborted) return new AunFsError("ABORTED", "桌面布局操作已取消");
  return new AunFsError("UNSUPPORTED", "当前 AUN 布局端口未配置该授权操作");
}

export class AunDesktopLayouts implements AunDesktopLayoutsPort {
  constructor(private readonly options: { readPublic?: typeof readPublicAunFsBytes } = {}) {}

  async readPublic(publisherAid: string, path: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    checkRead(publisherAid, path, maxBytes);
    if (signal?.aborted) throw unavailable(signal);
    return (this.options.readPublic ?? readPublicAunFsBytes)(publisherAid, path, maxBytes, signal);
  }

  async publish(_publisherAid: string, _release: LayoutRelease, signal?: AbortSignal): Promise<void> {
    throw unavailable(signal);
  }

  async notify(_diagnostic: LayoutDiagnostic, signal?: AbortSignal): Promise<{ requestId: string; status: string }> {
    throw unavailable(signal);
  }

  async queryNotification(_requestId: string, signal?: AbortSignal): Promise<{ requestId: string; status: string }> {
    throw unavailable(signal);
  }
}
