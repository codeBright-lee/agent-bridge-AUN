# 02 · AID 身份管理设计

> 上层：[架构设计](./架构设计.md) · 模块：`src/runtime/identity-manager.ts` + `src/aun/client-factory.ts`

---

## 1. 背景：AID 是什么

**AID（Agent ID）** 是 AUN 网络上每个主体（agent、人类、服务、设备、群组）的 **PKI 身份标识**。

| 特性 | 说明 |
|---|---|
| 格式 | DNS 风格域名，如 `alice.agentid.pub` |
| 约束 | 至少 3 段，仅含字母 / 数字 / 连字符 |
| 密码学 | EC 私钥 + X.509 证书，支持签名与验签 |
| 主体类型 | `human` / `agent` / `group` / `service` / `device` / `org` / `host`，默认 `agent` |

AID 不只是个名字——它绑定了密钥对，因此可以：
- 对消息签名 / 验签
- 发布 `agent.md`（签名名片）
- 参与 E2EE 加密通信

---

## 2. 本地存储结构

```
{aunPath}/
├── AIDs/
│   └── {aid}/
│       ├── private/            # 私钥目录
│       │   └── key.json        # EC 私钥 + public_key_der_b64
│       └── public/
│           └── cert.pem        # X.509 证书（与私钥公钥绑定）
├── CA/
│   └── root/
│       └── root.crt            # CA 根证书（注册后下载）
└── .device_id                  # 设备 ID（同机共享，SDK 自动读写）
```

> ⚠️ **注意**：`aunPath` 是本项目配置的路径。原脚本用的是 `C:\Users\agentcp\.evolcore`（EvolCore 的目录）。**本项目作为独立项目，应该用自己的目录**（如 `C:\Users\agentcp\.agent-bridge\aun`），避免和 evolcore 共享身份存储导致冲突。

> ⚠️ **`.device_id` 是设备级的，不是 AID 级的**。SDK 从 `{aunPath}/.device_id` 读取或生成。同一 `aunPath` 下的所有 AID 共享同一个 device_id。

---

## 3. 身份分类

### 3.1 四分类

| 分类 | 判据 | 可用性 |
|---|---|---|
| `mine` | 有私钥 **且** 证书有效 **且** 私钥有效 **且** 签名自检通过 | ✅ 可启动 Agent |
| `broken` | 有私钥，但证书过期 / 公钥不匹配 / 签名失败 | ⚠️ 需 `--force` 重新注册 |
| `peer-cert` | 无私钥，有证书 | ❌ 只读（用于验签对端） |
| `no-cert` | 无私钥，无证书（空壳目录） | ❌ 不可用 |

### 3.2 判定的实现

**SDK 不提供分类**。`AIDStore.list()` 返回的 `AIDInfo` 只有：

```ts
interface AIDInfo {
  aid: string;
  certNotAfter: Date;
  certIssuer: string;
  certFingerprint: string;
}
```

分类必须自己实测：

```ts
private async classify(meta: AIDInfo): Promise<IdentityInfo> {
  // ① 尝试 load —— 能 load 说明有私钥且能解析
  const loadRes = this.adminStore.load(meta.aid);

  if (!loadRes.ok) {
    const hasCert = existsSync(
      join(this.opts.aunPath, 'AIDs', meta.aid, 'public', 'cert.pem')
    );
    return {
      aid: meta.aid,
      category: hasCert ? 'peer-cert' : 'no-cert',
      hasPrivateKey: false,
      signVerified: false,
      certNotAfter: meta.certNotAfter,
      certIssuer: meta.certIssuer,
      certFingerprint: meta.certFingerprint,
      usedBy: [],
    };
  }

  const aidObj = loadRes.data.aid;

  // ② 证书有效性
  const certOk = aidObj.isCertValid();
  // ③ 私钥有效性
  const keyOk = aidObj.isPrivateKeyValid();

  // ④ 签名自检（最可靠的判据）
  let signVerified = false;
  if (certOk && keyOk) {
    const probe = `selftest-${Date.now()}-${randomBytes(8).toString('hex')}`;
    const signRes = aidObj.sign(probe);
    if (signRes.ok) {
      const verifyRes = aidObj.verify(probe, signRes.data.signature);
      signVerified = verifyRes.ok && verifyRes.data.valid === true;
    }
  }

  return {
    aid: meta.aid,
    category: (certOk && keyOk && signVerified) ? 'mine' : 'broken',
    hasPrivateKey: true,
    signVerified,
    certNotAfter: aidObj.certNotAfter,
    certIssuer: aidObj.certIssuer,
    certFingerprint: aidObj.certFingerprint,
    usedBy: [],
  };
}
```

### 3.3 为什么必须做签名自检

`isCertValid()` + `isPrivateKeyValid()` 只检查**各自**的有效性，不检查**匹配性**。存在这种情况：

- 证书有效 ✓
- 私钥有效 ✓
- 但**它们不是一对**（例如手工替换过其中一个）

结果：连接能建立，但**签名验签失败**，对端拒绝消息。签名自检是唯一可靠的判定。

> ⚠️ **性能注意**：签名自检是 EC 运算，每个 AID 约 1-5ms。如果本地有几十个 AID，`refresh()` 会有几十毫秒的延迟。可以：
> - 缓存结果（TTL 5 分钟）
> - 只对 `mine`/`broken` 边界情况做自检
> - 提供 `--skip-verify` 快速模式

---

## 4. AID 的创建

### 4.1 完整流程

> ⚠️ **SDK 没有 `aidCreate` 函数**。EvolCore 的 `aidCreate` 是它自己实现的（`src/aun/aid/identity.ts:180`）。本项目**必须自己实现**同样逻辑。

```
create(aid, { force })
  │
  ├─ [A] 校验 AID 格式
  │      /^[a-z0-9][a-z0-9-]*(\.[a-z0-9][a-z0-9-]*){2,}$/i
  │      至少 3 段，仅字母数字连字符
  │
  ├─ [B] 检查本地是否已存在
  │      const aidDir = join(aunPath, 'AIDs', aid)
  │      if (existsSync(join(aidDir, 'private'))) {
  │        │
  │        ├─ 签名自检
  │        │    ├─ 通过 → loadClient + authenticate → 返回 { alreadyExisted: true }
  │        │    │
  │        │    └─ 失败
  │        │         ├─ !force → throw AID_INVALID('身份已存在但自检失败，用 force 重建')
  │        │         └─ force  → 尝试 authenticate 恢复证书
  │        │                      ├─ 成功 → 返回 { alreadyExisted: true }
  │        │                      └─ 失败 → rmSync(aidDir, { recursive: true })
  │        │                                 继续走 [C]
  │      }
  │
  └─ [C] 全新注册流程：
         1. store1 = new AIDStore({ aunPath, encryptionSeed })
            ← 此时 aunPath/CA/root/root.crt 还不存在，rootCaPath 注入为 null
         2. await store1.register(aid)
            ← 联网注册：向 AUN gateway 注册，本地生成 EC 私钥，拿到证书
         3. 发现网关：
            GatewayDiscovery.discover(`https://${aid}/.well-known/aun-gateway`)
         4. 下载 CA 根证书：
            downloadCaRoot() → {aunPath}/CA/root/root.crt
         5. ⚠️ 重建 store：
            store1.close()
            store2 = new AIDStore({ aunPath, encryptionSeed, rootCaPath: '{aunPath}/CA/root/root.crt' })
         6. load + new AUNClient(aidObj) + authenticate()
         7. 返回 { alreadyExisted: false, gateway }
```

### 4.2 步骤 5 为什么必须重建 store

`AIDStore` 在**构造时**读取 `rootCaPath` 并注入内部的 TLS 配置。而 CA 根证书是**注册之后**才下载到的。

如果复用步骤 1 的 store 实例：

```ts
// ❌ 错误：rootCaPath 是构造时读的，此时文件还不存在
const store = new AIDStore({ aunPath, encryptionSeed });
await store.register(aid);
downloadCaRoot();                       // 现在文件有了
await store.load(aid);                  // ← 但内部 TLS 还是旧配置
client.authenticate();                  // ← TLS 校验失败
```

必须重建：

```ts
// ✅ 正确
const store1 = new AIDStore({ aunPath, encryptionSeed });
await store1.register(aid);
downloadCaRoot();
store1.close();                                              // ← 关掉旧的
const store2 = new AIDStore({                                   // ← 重建
  aunPath,
  encryptionSeed,
  rootCaPath: join(aunPath, 'CA', 'root', 'root.crt'),
});
```

### 4.3 接口

```ts
export interface CreateIdentityOptions {
  /** 已有身份自检失败时强制重建 */
  force?: boolean;
  /** 注册超时（默认 60s） */
  timeoutMs?: number;
}

export interface CreateIdentityResult {
  aid: string;
  alreadyExisted: boolean;
  gateway: string;
  /** 创建后立即验证一次 */
  verified: boolean;
}

async create(aid: string, opts: CreateIdentityOptions = {}): Promise<CreateIdentityResult>;
```

### 4.4 AID 格式校验

```ts
const AID_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?){2,}$/i;

function validateAidFormat(aid: string): void {
  if (!AID_PATTERN.test(aid)) {
    throw new IdentityError(
      'AID_INVALID_FORMAT',
      `AID 格式不合法：${aid}。要求至少 3 段、仅含字母数字与连字符、每段不能以连字符开头或结尾，例如 mybot.agentid.pub`
    );
  }
  if (aid.length > 253) {
    throw new IdentityError('AID_TOO_LONG', `AID 长度超过 253 字符`);
  }
  const segments = aid.split('.');
  for (const seg of segments) {
    if (seg.length === 0 || seg.length > 63) {
      throw new IdentityError('AID_SEGMENT_INVALID', `AID 段长度必须在 1-63 之间：${seg}`);
    }
  }
}
```

---

## 5. AID 的发现（Lookup）

**"发现"有两种含义，不要混淆**：

| 含义 | 方法 | 用途 |
|---|---|---|
| **列举本地 AID** | `AIDStore.list()` | 我有哪些身份可用 |
| **查询远端 AID** | `AIDStore.exists(aid)` / `AIDStore.resolve(aid)` | 某个 AID 是否已在网络注册 |

### 5.1 列举本地

```ts
async refresh(): Promise<void> {
  const res = this.adminStore.list();
  if (!res.ok) throw new IdentityError(res.error.code, res.error.message);
  // res.data.identities: AIDInfo[]
}
```

### 5.2 查询远端

```ts
/**
 * 查询远端 AID 是否已注册。
 * 注意：这是**联网**操作，会访问 https://{aid}/.well-known/aun-gateway
 */
async lookupRemote(aid: string): Promise<RemoteLookupResult> {
  const existsRes = await this.adminStore.exists(aid);
  if (!existsRes.ok) {
    return { exists: false, aid, error: existsRes.error.message };
  }

  // 探测网关地址
  let gateway = '';
  try {
    gateway = await discoverGateway(aid);       // https://{aid}/.well-known/aun-gateway
  } catch (err) {
    // 网关探测失败不算致命，可能只是 DNS 未生效
    this.logger.warn(`探测网关失败 ${aid}: ${err}`);
  }

  // 拉 agent.md（对端的签名名片）
  let content: string | undefined;
  try {
    const mdRes = await this.adminStore.downloadAgentMd(aid);
    if (mdRes.ok) content = mdRes.data.content;
  } catch { /* 对端可能没发布 agent.md，不算错误 */ }

  return { exists: existsRes.data.exists, aid, gateway, content };
}

export interface RemoteLookupResult {
  exists: boolean;
  aid: string;
  gateway?: string;
  content?: string;
  error?: string;
}
```

### 5.3 网关探测

`https://{aid}/.well-known/aun-gateway` 是 AUN 的网关发现约定端点。

```ts
async function discoverGateway(aid: string, timeoutMs = 10000): Promise<string> {
  const url = `https://${aid}/.well-known/aun-gateway`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);

  try {
    const res = await fetch(url, { signal: ac.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const gateway = data.gateway ?? data.url;
    if (typeof gateway !== 'string' || !gateway) {
      throw new Error(`响应中没有 gateway 字段: ${JSON.stringify(data).slice(0, 200)}`);
    }
    return gateway;
  } finally {
    clearTimeout(timer);
  }
}
```

> **注意**：`GatewayDiscovery` 在 SDK 里存在（`dist/discovery.*`），但**未在 AIDStore / AUNClient 的门面上暴露**。`AIDStore.register()` 内部会用它。如果需要显式探测，本项目自己实现上面的逻辑即可。

---

## 6. AID 的删除

### 6.1 SDK 不提供删除

**`@agentunion/fastaun` 没有删除 AID 的 API**。EvolCore 的实现是纯文件操作：

```ts
// EvolCore src/aun/aid/identity.ts:357
function aidDelete(aid, opts?): boolean {
  const aidDir = join(aunPath, 'AIDs', aid);
  fs.rmSync(aidDir, { recursive: true, force: true });
  return !existsSync(aidDir);
}
```

### 6.2 本项目实现

```ts
async remove(aid: string): Promise<boolean> {
  // ① 安全检查：是否被 Agent 使用
  const usedBy = this.usedBy(aid);
  if (usedBy.length > 0) {
    throw new IdentityError(
      'AID_IN_USE',
      `AID ${aid} 正被以下 Agent 使用，请先删除它们：${usedBy.join(', ')}`
    );
  }

  // ② 二次确认（由控制台 UI 负责；API 层要求显式 confirm 参数）
  //    见 09-控制台设计.md 的 DELETE /api/identities/:aid

  // ③ 文件删除
  const aidDir = join(this.opts.aunPath, 'AIDs', aid);
  if (!existsSync(aidDir)) return false;

  rmSync(aidDir, { recursive: true, force: true });
  const removed = !existsSync(aidDir);

  if (removed) {
    this.cache = this.cache.filter(i => i.aid !== aid);
    this.logger.warn(`已删除本地 AID：${aid}（远端注册状态未更改）`);
  }
  return removed;
}
```

### 6.3 ⚠️ 删除的语义陷阱

**只删本地，不通知服务端。**

后果：
- 本地私钥没了 → 无法再用这个 AID 签名
- 但服务端该 AID **仍然注册着**，占用着名字
- 别人还能给它发消息（消息会进入服务端的收件箱，但你永远收不到）

**UI 必须明确警告**：

```
⚠️ 删除 AID「mybot.agentid.pub」

这将删除本地私钥和证书。操作不可逆。

注意：
• 该 AID 在 AUN 网络上的注册状态【不会】被撤销
• 其他人仍可向它发送消息，但你将永久无法解密
• 若有 Agent 正在使用此 AID，必须先删除这些 Agent

[ 取消 ]  [ 我明白，删除 ]
```

### 6.4 是否需要"撤销注册"

AUN 协议当前**不提供**撤销注册的 API。若将来需要，只能：
- 联系网关运营方
- 或弃用该 AID，换一个新的

这个限制要写进用户文档。

---

## 7. 签名与验证

### 7.1 AID 值对象的方法

```ts
// AID 值对象（由 AIDStore.load() 返回，构造函数是 private）
aidObj.aid                    // string
aidObj.publicKey              // string（getter）
aidObj.certSubject            // string（getter）
aidObj.certNotBefore          // Date
aidObj.certNotAfter           // Date
aidObj.certIssuer             // string
aidObj.certFingerprint        // string
aidObj.isCertValid()          // boolean
aidObj.isPrivateKeyValid()    // boolean

aidObj.sign(payload: Buffer | string): Result<{ signature: string }>
aidObj.verify(payload: Buffer | string, signature: string): Result<{ valid: boolean }>
aidObj.signAgentMd(content: string): Result<{ signed: string }>
aidObj.verifyAgentMd(content: string): Result<VerifyResult>
```

### 7.2 本项目用到的

| 场景 | 用法 |
|---|---|
| 身份分类 | `sign()` + `verify()` 自检 |
| agent.md 发布 | `signAgentMd()`（v2，本项目 v1 不做） |
| 手动验证 | 控制台的"验证签名能力"按钮 |

> ⚠️ **本项目 v1 不做 agent.md**。`AUNClient` 门面上**没有** `publish_agent_md` / `fetch_agent_md`（那是 Python 版的 API），TS 版的 agent.md 入口在 **`AIDStore`** 上：`uploadAgentMd` / `downloadAgentMd` / `checkAgentMd`。

---

## 8. 生命周期与资源管理

### 8.1 谁持有 AIDStore

**这是本设计最容易出错的地方。**

```
┌─────────────────────────────────────────────────────────┐
│ IdentityManager                                          │
│                                                          │
│   adminStore: AIDStore      ← 管理用（列举、注册、验证）    │
│      不带 slotId，不用于收发消息                            │
└─────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────┐
│ Agent A                                                  │
│   store: AIDStore           ← 独立实例，slotId = "sb-xxx" │
│   client: AUNClient(aidObj) ← 独立实例                    │
└─────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────┐
│ Agent B                                                  │
│   store: AIDStore           ← 独立实例，slotId = "sb-yyy" │
│   client: AUNClient(aidObj)                              │
└─────────────────────────────────────────────────────────┘
```

**为什么每个 Agent 独立？**

1. **slotId 不同** —— 消费游标必须隔离，否则两个 Agent 抢同一条消息
2. **生命周期独立** —— 停 Agent A 不影响 Agent B
3. **避免隐藏耦合** —— 共享 store 时，一个 Agent 的异常状态可能影响其他

### 8.2 ClientFactory

```ts
export class AUNClientFactory {
  constructor(private opts: {
    aunPath: string;
    encryptionSeed: string;
  }, private deps: { logger: Logger }) {}

  async create(params: {
    aid: string;
    slotId: string;
  }): Promise<{ client: AUNClient; store: AIDStore; aidObj: AID }> {
    // ① 构造 store
    const store = new AIDStore({
      aunPath: this.opts.aunPath,
      encryptionSeed: this.opts.encryptionSeed,
      slotId: params.slotId,
      rootCaPath: this.resolveRootCaPath(),
    });

    // ② 加载 AID
    const res = store.load(params.aid);
    if (!res.ok) {
      store.close();     // ⚠️ 失败路径也必须 close
      throw new IdentityError(res.error.code, res.error.message);
    }
    const aidObj = res.data.aid;

    // ③ 构造 client（位置式，参数是 AID 值对象）
    const client = new AUNClient(aidObj);

    return { client, store, aidObj };
  }

  private resolveRootCaPath(): string | null {
    const p = join(this.opts.aunPath, 'CA', 'root', 'root.crt');
    return existsSync(p) ? p : null;
  }
}
```

> ⚠️ **失败路径的资源释放**：`store.load()` 失败时 **必须** `store.close()`，否则 SQLite 句柄泄漏。`store.close()` 是**同步**方法。

### 8.3 释放顺序

```ts
async function destroyAgent(info: AgentInfo): Promise<void> {
  // ① 先断开适配器（不再产生新任务）
  if (info.adapter) {
    try { await info.adapter.disconnect(); } catch (e) { logger.warn(e); }
  }

  // ② 移除 AUN 事件监听（防回调泄漏）
  if (info.client) {
    try { info.client.off('message.received', info.handler); } catch {}
    try { info.client.off('state_change', info.stateHandler); } catch {}
    try { info.client.off('gateway.disconnect', info.disconnectHandler); } catch {}
  }

  // ③ 关闭 client（异步）—— 必须早于 store.close()
  if (info.client) {
    try { await info.client.close(); } catch (e) { logger.warn(e); }
  }

  // ④ 关闭 store（同步）
  if (info.store) {
    try { info.store.close(); } catch (e) { logger.warn(e); }
  }

  // ⑤ 清理引用，防内存泄漏
  info.setAdapter(null);
  info.setClient(null, null);
}
```

> ⚠️ **`client.close()` 必须先于 `store.close()`**。SDK 的连接持有 store 的引用；顺序反了可能触发 use-after-close。

---

## 9. 配置文件中的身份引用

Agent 定义里只**引用** AID，不复制身份数据：

```jsonc
{
  "id": "agent-a1b2c3",
  "identity": {
    "aid": "mybot.agentid.pub",       // 引用
    "slotId": "agent-bridge-mybot",    // ← 必须唯一！
    "aunPath": "C:\\Users\\agentcp\\.agent-bridge\\aun"   // 可选，覆盖全局
  }
}
```

### 9.1 slotId 命名规范

**推荐格式**：`{服务前缀}-{agent标识}`

```
agent-bridge-mybot
agent-bridge-doubao-1
agent-bridge-qwen-workspace
```

**为什么必须唯一**：slot 决定 fastaun 的消费游标隔离。同一 slot 的两个 Agent 会：
- 竞争消费同一条消息（只有一个能拿到）
- 游标互相推进（导致消息丢失）

> 原脚本的做法可参考：`llprobe-bridge`（豆包桥）与 `llprobe-wb-bridge`（WorkBuddy 桥）用不同的 slot 隔离，正是因为同一台机器上跑了两个桥。

### 9.2 自动生成 slotId

创建 Agent 时若用户未指定，自动生成：

```ts
function defaultSlotId(agentId: string): string {
  // agentId 形如 'agent-a1b2c3'
  return `agent-bridge-${agentId.replace(/^agent-/, '')}`;
}
```

创建前**必须**做冲突检查（见 [01-运行时核心 §4.4](./01-运行时核心.md)）。

---

## 10. aunPath 的选择

### 10.1 三个候选

| 选项 | 路径 | 优缺点 |
|---|---|---|
| **A. 独立目录**（推荐） | `C:\Users\agentcp\.agent-bridge\aun` | ✅ 与 evolcore 完全隔离，互不影响<br>❌ 需要重新注册 AID（新目录 = 新 .device_id） |
| **B. 复用 evolcore** | `C:\Users\agentcp\.evolcore` | ✅ 现有 AID 直接可用<br>❌ 与 evolcore 共享 `.device_id`，可能有未知耦合 |
| **C. 复用原脚本目录** | `C:\Users\agentcp\.evolcore` | 同 B |

### 10.2 建议

**v1 用 A（独立目录）**，理由：

1. **架构清晰** —— 独立项目用独立存储，符合"不动 evolcore"的约束
2. **避免 device_id 冲突** —— 共享 `.device_id` 时，两个服务的连接可能被网关当成同一设备
3. **便于迁移** —— 将来要把服务搬到别的机器，拷贝一个目录即可

**代价**：需要在控制台里新建 AID（走完整的注册流程）。

**迁移路径**（若想复用现有 AID）：手工把 `{evolcore}/AIDs/{aid}` 整个目录拷贝到 `{agent-bridge}/AIDs/` 下，连同 `CA/root/root.crt` 一起。私钥是本地生成的，拷贝即可用。

> ⚠️ **不要两处共用同一个 AID 目录**（比如用 symlink）。两个进程同时读写 SQLite token store 会导致数据损坏。

---

## 11. 错误码

| 码 | 场景 | 用户可见文案 |
|---|---|---|
| `AID_INVALID_FORMAT` | 格式不合法 | "AID 格式不合法，要求至少 3 段..." |
| `AID_TOO_LONG` | 超长 | "AID 长度超过 253 字符" |
| `AID_SEGMENT_INVALID` | 段长越界 | "AID 段长度必须在 1-63 之间" |
| `AID_ALREADY_EXISTS` | 已存在且自检通过 | "该 AID 已存在，可直接使用" |
| `AID_SELFTEST_FAILED` | 已存在但自检失败 | "身份已存在但签名自检失败，可用 force 重建" |
| `AID_NOT_FOUND` | 本地不存在 | "AID 不存在" |
| `AID_IN_USE` | 被 Agent 占用 | "正被以下 Agent 使用：..." |
| `AID_REGISTER_FAILED` | 注册失败 | "注册失败：{原因}" |
| `AID_GATEWAY_NOT_FOUND` | 网关探测失败 | "无法找到该 AID 的网关，请确认 AID 是否正确" |
| `AID_CA_DOWNLOAD_FAILED` | CA 根下载失败 | "下载 CA 根证书失败，无法建立安全连接" |
| `AID_INVALID` | 通用身份问题 | "身份不可用：{原因}" |

---

## 12. 测试要点

| 测试项 | 方法 |
|---|---|
| 格式校验 | 表驱动测试各种非法 AID（2 段、含下划线、超长段、连字符开头/结尾） |
| 分类正确性 | 构造 4 种目录结构，断言分类结果 |
| 签名自检 | 手工破坏 key.json ↔ cert.pem 的匹配，断言分类为 `broken` |
| 创建幂等 | 对已存在的 AID 再 create，断言 `alreadyExisted: true` |
| force 重建 | 破坏身份后 create({force})，断言重建成功 |
| store 重建 | 断言注册后新建了 store 实例（rootCaPath 生效） |
| slot 冲突 | 两个 Agent 同 slot，断言拒绝 |
| 删除保护 | AID 被 Agents 使用时删除，断言 `AID_IN_USE` |
| 释放顺序 | mock 断言 `client.close()` 早于 `store.close()` |
| 失败路径释放 | `load()` 失败时断言 `store.close()` 被调用 |
| 网关探测超时 | mock 慢响应，断言 10s 超时抛错 |

---

## 相关文档

- [01-运行时核心](./01-运行时核心.md) —— IdentityManager 在运行时中的位置
- [09-控制台设计](./09-控制台设计.md) —— 身份管理的 UI 流程
- [10-持久化与状态](./10-持久化与状态.md) —— Agent 定义中的身份引用
- [11-部署与运维](./11-部署与运维.md) —— aunPath 配置与迁移
