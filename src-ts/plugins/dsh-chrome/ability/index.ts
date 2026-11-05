import type { PluginAbility } from "../../../plugin";
import { createReadinessAbility } from "../../dsh/ability";
import { createGeneratedAbilities } from "./generated";

export { createReadinessAbility, readinessDefinition } from "../../dsh/ability";

export function createDshChromeAbilities(health: () => Promise<{ status: string }>): PluginAbility[] {
  return [createReadinessAbility(health), ...createGeneratedAbilities()];
}
