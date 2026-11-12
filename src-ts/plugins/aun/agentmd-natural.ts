export interface NaturalProfileCommand { target: string; verb: "get" | "set"; values: string[]; }

/** 确定性的中文名片指令；不从模糊措辞推断新内容或授权。 */
export function parseNaturalProfileCommand(text: string): NaturalProfileCommand | undefined {
  const target = "([a-z0-9][a-z0-9_-]*(?:\\.[a-z0-9-]+)*)";
  const change = new RegExp(`^(?:请)?(?:帮我)?(?:把|将)\\s*${target}\\s*的(?:名片)?(描述|简介|能力介绍|介绍正文|显示名称|名称)\\s*(?:修改为|设置为|改成|改为|设为)\\s*[：:]?\\s*([\\s\\S]+)$`, "i").exec(text.trim());
  if (change) {
    let value = change[3].trim();
    if ((value.startsWith("“") && value.endsWith("”")) || (value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    const field = ["描述", "简介"].includes(change[2]) ? "description" : ["显示名称", "名称"].includes(change[2]) ? "name" : "body";
    return { target: change[1].toLowerCase(), verb: "set", values: [field, value] };
  }
  const read = new RegExp(`^(?:请)?(?:帮我)?(?:查看|看一下|读取)\\s*${target}\\s*的(?:名片|描述|简介|能力介绍)[。！!]?\\s*$`, "i").exec(text.trim());
  return read ? { target: read[1].toLowerCase(), verb: "get", values: [] } : undefined;
}
