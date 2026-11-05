import type { PluginAbility } from "../../../../plugin";

interface GeneratedAbility { enabled: boolean; ability: PluginAbility; }
const generated: GeneratedAbility[] = [];

export function createGeneratedAbilities(): PluginAbility[] {
  return generated.filter(item => item.enabled).map(item => item.ability);
}
