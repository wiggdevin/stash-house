/** A tool error whose message is ours (safe to show the model). */
export class ToolError extends Error {}
/**
 * The sync server refused a write of this peer (`reason` is the server's close reason) and stored none of it, or the
 * connection dropped before it confirmed an exact removal. The peer's canvas copy is reloaded on its next ready().
 */
export class CanvasWriteRefused extends ToolError {
  constructor(readonly reason: string, message: string) { super(message); }
}
