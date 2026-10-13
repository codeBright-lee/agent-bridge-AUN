# AUN Channel Implementation Plan

> **For agentic workers:** Implement task-by-task in this worktree with tests before production code.

**Goal:** Add a dynamically discovered AUN channel plugin that can create/register AIDs, connect an existing AID, receive/send text messages, and expose safe plugin health/configuration.

**Architecture:** The plugin runs in-process and loads `@agentunion/fastaun` at runtime. It owns an `AIDStore` and `AUNClient`, exposes `POST /api/plugins/aun/aid`, and optionally publishes normalized messages through an injected channel ingress. No AUN SDK code enters the bridge core.

**Tech Stack:** TypeScript/CommonJS, Node HTTP APIs, existing PluginManager, `@agentunion/fastaun` 0.5.x.

---

### Task 1: Add the SDK dependency and AUN manifest

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Create: `plugins/aun/plugin.json`
- Create: `plugins/aun/config.schema.json`

- [ ] Add a local file dependency on `/home/lihui/dev-lih/kite/aun-sdk-core/ts` under the package name `@agentunion/fastaun`.
- [ ] Declare AUN capabilities: `channel`, `channel.identity.create`, `channel.receive`, `channel.send`, `health`.
- [ ] Define config schema for `aid`, `aun_path`, `encryption_seed`, `verify_ssl`, `root_ca_path`, `allow_from`, and `delivery_mode`.
- [ ] Run `npm install` and `npm run build`.

### Task 2: Define channel message and AUN message helpers with tests

**Files:**
- Create: `src-ts/channel.ts`
- Create: `src-ts/plugins/aun/messages.ts`
- Create: `tests-ts/aun-messages.test.ts`

- [ ] Write tests for text extraction, self-message filtering, allow-list matching, and bounded duplicate detection.
- [ ] Run the focused test and observe the missing-module failure.
- [ ] Implement the smallest `ChannelMessage`/ingress types and message helpers.
- [ ] Run the focused test and verify it passes.

### Task 3: Implement the AUN plugin and management route with tests

**Files:**
- Create: `src-ts/plugins/aun/index.ts`
- Create: `tests-ts/aun-plugin.test.ts`

- [ ] Write tests with an injected fake SDK for degraded startup without an AID, AID registration route, safe response fields, message subscription, encrypted send, and close-before-store order.
- [ ] Run focused tests and observe failure.
- [ ] Implement runtime SDK loading, AIDStore lifecycle, AUNClient lifecycle, registration handler, config persistence, message ingress, health, and text reply.
- [ ] Keep secrets out of logs/responses and return `degraded` without an AID.
- [ ] Run focused tests and verify all pass.

### Task 4: Wire discovery and verify the worktree

**Files:**
- Modify: `src-ts/plugin-manager.ts`
- Modify: `src-ts/plugin.ts` only if the compiled plugin needs the optional context type
- Create: `tests-ts/aun-discovery.test.ts`

- [ ] Ensure the flat `plugins/aun/plugin.json` is discovered and its compiled development entry resolves.
- [ ] Add only the minimal optional context typing needed for injected channel ingress.
- [ ] Run `npm run build`, `npm test`, and `git diff --check`.
- [ ] Run a real SDK AID registration command only when Gateway configuration is supplied; otherwise report that the network integration gate is unavailable.
- [ ] Commit the worktree branch without merging it to `main`.

