/**
 * The `tray` generated-UI library, v1 (wave 2 slice 2F): the arrival tray of recent extension saves. Its one program is
 * `root = ArrivalTray()`: the tray takes no props, it reads the saves from the app's own API, so nothing in the source
 * can steer what it shows. The agent answers "Sort recent saves" with this panel and no model call.
 */
export const trayLibraryId = "tray";
export const trayVersion = 1;
export const TRAY_SOURCE = "root = ArrivalTray()";
/** How many recent extension saves the tray shows. */
export const TRAY_LIMIT = 24;

/** The checked program, or null. A partial (streaming) source is never shown. Never pass unchecked programs to Renderer. */
export function trayProgram(source: string, streaming: boolean): string | null {
  if (streaming) return null;
  return /^\s*root\s*=\s*ArrivalTray\s*\(\s*\)\s*$/.test(source) ? TRAY_SOURCE : null;
}

/** True for the dock chip and close wordings ("Sort recent saves", "sort my recent saves", "show recent saves"). */
export function asksForArrivalTray(message: string): boolean {
  return /^\s*(sort|show|review)\s+(my\s+)?(recent|new)\s+saves\s*[.!]?\s*$/i.test(message);
}
