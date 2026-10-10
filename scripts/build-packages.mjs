import { cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

const root = process.cwd();
const compiled = join(root, "dist", "src-ts");

for (const id of ["qwenwork", "abweb", "dsh", "doubao", "aun", "workbuddy", "feishu"]) {
  const target = join(root, "packages", id, "dist", "src-ts");
  await rm(join(root, "packages", id, "dist"), { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  await cp(join(compiled, "agent.js"), join(target, "agent.js"));
  if (id === "aun") {
    await cp(join(compiled, "channel.js"), join(target, "channel.js"));
    await cp(join(compiled, "local-aids.js"), join(target, "local-aids.js"));
  }
  if (id === "feishu") await cp(join(compiled, "channel.js"), join(target, "channel.js"));
  if (id === "dsh") {
    await cp(join(compiled, "dsh-agent.js"), join(target, "dsh-agent.js"));
    await cp(join(compiled, "dsh-paths.js"), join(target, "dsh-paths.js"));
    await cp(join(root, "src-ts", "headless-account.patch.yml"), join(target, "headless-account.patch.yml"));
    await mkdir(join(target, "plugins", "qwenwork"), { recursive: true });
    await cp(join(compiled, "plugins", "qwenwork", "openai-adapter.js"), join(target, "plugins", "qwenwork", "openai-adapter.js"));
  }
  await cp(join(compiled, "plugins", id), join(target, "plugins", id), { recursive: true });
  if (id === "abweb") await cp(join(root, "src-ts", "plugins", "abweb", "public"), join(target, "plugins", id, "public"), { recursive: true });
}
