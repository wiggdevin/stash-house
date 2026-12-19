export const trayLibraryId = "tray";
export const trayVersion = 1;
export const TRAY_SOURCE = "root = ArrivalTray()";
export const TRAY_LIMIT = 24;

export const trayProgram = (source: string, streaming: boolean) =>
  !streaming && /^\s*root\s*=\s*ArrivalTray\s*\(\s*\)\s*$/.test(source) ? TRAY_SOURCE : null;

export const asksForArrivalTray = (message: string) =>
  /^\s*(sort|show|review)\s+(my\s+)?(recent|new)\s+saves\s*[.!]?\s*$/i.test(message);
