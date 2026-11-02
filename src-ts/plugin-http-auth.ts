import type { IncomingMessage } from "node:http";

const actors = new WeakMap<IncomingMessage, "local" | "authenticated">();
export interface ManagementSession { readonly id: string; readonly expiresAt: number; }
const sessions = new WeakMap<IncomingMessage, ManagementSession>();

export function managementActor(request: IncomingMessage): "local" | "authenticated" | undefined { return actors.get(request); }
export function managementSession(request: IncomingMessage): ManagementSession | undefined { return sessions.get(request); }

export function setManagementActor(request: IncomingMessage, actor: "local" | "authenticated" | undefined, session?: ManagementSession): void {
  if (actor) actors.set(request, actor);
  else actors.delete(request);
  if (actor && session) sessions.set(request, Object.freeze({ ...session }));
  else sessions.delete(request);
}
