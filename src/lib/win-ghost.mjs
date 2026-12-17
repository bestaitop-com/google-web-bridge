import { execFileSync } from "node:child_process";

const LIST_CHROME_HWNDS_PS = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class GwbWinList {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public static string Run(string marker) {
    var all = new List<string>();
    var iconic = new List<string>();
    string matched = "0";
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var cls = new StringBuilder(128);
      GetClassName(h, cls, 128);
      if (cls.ToString() != "Chrome_WidgetWin_1") return true;
      string id = h.ToInt64().ToString();
      all.Add(id);
      if (IsIconic(h)) iconic.Add(id);
      if (!string.IsNullOrEmpty(marker) && matched == "0") {
        var title = new StringBuilder(512);
        GetWindowText(h, title, 512);
        if (title.ToString().IndexOf(marker, StringComparison.Ordinal) >= 0) {
          matched = id;
        }
      }
      return true;
    }, IntPtr.Zero);
    return GetForegroundWindow().ToInt64() + "|" + string.Join(",", all) + "|" + string.Join(",", iconic) + "|" + matched;
  }
}
"@
[GwbWinList]::Run($env:GWB_TITLE_MARKER)
`;

const GHOST_ANCHOR_DRIFT_TOLERANCE_PX = 80;
const GHOST_CASCADE_TOLERANCE_DIP = 360;
export const HEALTHY_WORKER_NORMAL_BOUNDS = Object.freeze({
  left: 100,
  top: 60,
  width: 1360,
  height: 880,
});
const WORKER_BRIDGE_HOST_RE =
  /^(?:(?:[a-z0-9-]+\.)*(?:gemini\.google\.com|drive\.google\.com|docs\.google\.com|notebooklm\.google\.com|notebook\.google\.com|accounts\.google\.com|myaccount\.google\.com|labs\.google|flow\.google\.com|flowmusic\.app|googleusercontent\.com|gstatic\.com|googleapis\.com))$/i;

/**
 * Detect whether a newly-created normal user Chrome window inherited/cascaded off-screen bounds
 * from our off-edge ghost-worker anchor (e.g. ghost at bottom-right corner 2193,1233 causing
 * Chromium's WindowSizer to spawn a new user window at 2165,1157 — 99% off the bottom-right edge).
 */
export function isWindowCascadedNearGhost(bounds, parkedBounds, { toleranceDip = GHOST_CASCADE_TOLERANCE_DIP } = {}) {
  if (!bounds || typeof bounds !== "object" || !parkedBounds || typeof parkedBounds !== "object") return false;
  const state = String(bounds.windowState || "").toLowerCase();
  if (state !== "normal") return false;
  const left = Number(bounds.left);
  const top = Number(bounds.top);
  const pLeft = Number(parkedBounds.left);
  const pTop = Number(parkedBounds.top);
  if (!Number.isFinite(left) || !Number.isFinite(top) || !Number.isFinite(pLeft) || !Number.isFinite(pTop)) {
    return false;
  }
  return Math.abs(left - pLeft) <= toleranceDip && Math.abs(top - pTop) <= toleranceDip;
}

/**
 * Check whether a minimized-worker window's restored (normal) bounds are tiny or drifted into a corner/off-edge,
 * which would poison Chrome's Preferences `browser.window_placement` if the worker window closes last.
 */
export function isWorkerRestoredBoundsAbnormal(bounds) {
  if (!bounds || typeof bounds !== "object") return false;
  const state = String(bounds.windowState || "").toLowerCase();
  if (state === "maximized" || state === "fullscreen") return false;
  const left = Number(bounds.left);
  const top = Number(bounds.top);
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if (Number.isFinite(width) && width > 0 && width < 520) return true;
  if (Number.isFinite(height) && height > 0 && height < 380) return true;
  if (Number.isFinite(left) && left < -160) return true;
  if (Number.isFinite(top) && top < -80) return true;
  if (Number.isFinite(left) && Number.isFinite(top) && left >= 1500 && top >= 700) return true;
  return false;
}

/**
 * Cheap pre-filter for a normal user Chrome window before querying `window.screen` work area over CDP.
 */
export function mightNeedScreenBoundsCheck(bounds) {
  if (!bounds || typeof bounds !== "object") return false;
  if (String(bounds.windowState || "").toLowerCase() !== "normal") return false;
  const left = Number(bounds.left);
  const top = Number(bounds.top);
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  if (Number.isFinite(width) && width > 0 && width < 520) return true;
  if (Number.isFinite(height) && height > 0 && height < 380) return true;
  if (Number.isFinite(left) && (left < -40 || left >= 900)) return true;
  if (Number.isFinite(top) && (top < -40 || top >= 450)) return true;
  return false;
}

/**
 * Universal detector for normal user Chrome windows that opened clipped off-edge, stuck in a tiny
 * bottom-right corner (e.g. after a small/corner window closed last before reboot), or cascaded from
 * a legacy off-edge ghost-worker. Preserves maximized/minimized windows, normal tiled/side-by-side
 * windows, multi-monitor windows (via per-window `screenWorkArea`), and OAuth/login popups (`hasOpener`).
 */
export function isUserWindowBoundsAbnormal(
  bounds,
  { parkedBounds = null, screenWorkArea = null, hasOpener = false } = {}
) {
  if (!bounds || typeof bounds !== "object") return false;
  const state = String(bounds.windowState || "").toLowerCase();
  if (state !== "normal") return false;

  if (parkedBounds && isWindowCascadedNearGhost(bounds, parkedBounds)) {
    return true;
  }

  const left = Number(bounds.left);
  const top = Number(bounds.top);
  const width = Number(bounds.width);
  const height = Number(bounds.height);

  if (!hasOpener) {
    if (Number.isFinite(width) && width > 0 && width < 380) return true;
    if (Number.isFinite(height) && height > 0 && height < 280) return true;
  }

  const sLeft = Number(screenWorkArea?.left);
  const sTop = Number(screenWorkArea?.top);
  const sWidth = Number(screenWorkArea?.width);
  const sHeight = Number(screenWorkArea?.height);
  const hasScreen =
    Number.isFinite(sLeft) &&
    Number.isFinite(sTop) &&
    Number.isFinite(sWidth) &&
    Number.isFinite(sHeight) &&
    sWidth > 0 &&
    sHeight > 0;

  if (hasScreen && Number.isFinite(left) && Number.isFinite(top) && Number.isFinite(width) && Number.isFinite(height)) {
    const visLeft = Math.max(left, sLeft);
    const visRight = Math.min(left + width, sLeft + sWidth);
    const visTop = Math.max(top, sTop);
    const visBottom = Math.min(top + height, sTop + sHeight);
    const visibleW = Math.max(0, visRight - visLeft);
    const visibleH = Math.max(0, visBottom - visTop);
    if (visibleW < 280 || visibleH < 200) {
      return true;
    }
    if (
      !hasOpener &&
      width < 520 &&
      height < 380 &&
      left + width >= sLeft + sWidth - 40 &&
      top + height >= sTop + sHeight - 40
    ) {
      return true;
    }
    return false;
  }

  if (!hasOpener && Number.isFinite(left) && Number.isFinite(top) && left >= 1800 && top >= 900) {
    return true;
  }
  return false;
}

/**
 * Identify a tab URL clearly opened by the user (new-tab page or external non-bridge website)
 * that got dropped into the invisible ghost-worker window because no normal Chrome window was open.
 */
export function isStrayUserUrlInWorker(url) {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^(?:chrome|edge|brave|vivaldi|opera):\/\/(?:newtab|new-tab-page)(?:\/|[?#]|$)/i.test(trimmed)) {
    return true;
  }
  if (/^(?:about:|chrome:|chrome-extension:|edge:|brave:|devtools:|blob:|data:|view-source:)/i.test(trimmed)) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (WORKER_BRIDGE_HOST_RE.test(host)) return false;
  if ((host === "google.com" || host === "www.google.com") && /^\/sorry(?:\/|$)/i.test(parsed.pathname)) {
    return false;
  }
  return true;
}

/**
 * Check whether a CDP targetInfo belongs to our persisted worker-window state.
 */
export function isKnownWorkerTarget(saved, targetInfo) {
  if (!saved || !targetInfo) return false;
  const tid = targetInfo.targetId;
  if (typeof targetInfo.url === "string" && targetInfo.url.startsWith("about:blank#gwb-anchor")) {
    return true;
  }
  if (!tid) return false;
  if (saved.anchorTargetId === tid || saved.defaultTargetId === tid || saved.targetId === tid) {
    return true;
  }
  for (const val of Object.values(saved.tabs || {})) {
    const known = typeof val === "string" ? val : val?.targetId;
    if (known === tid) return true;
  }
  return false;
}

/**
 * Evaluate whether CDP Browser.getWindowForTarget / Browser.getWindowBounds bounds are safe for
 * an invisible ghost-worker window (must NOT be maximized/fullscreen and must NOT drift onto
 * any monitor's visible desktop / tab-strip area where Chromium TabDragController attaches dragged tabs).
 *
 * When `parkedBounds` (recorded right after Win32 multi-monitor off-edge verification) is supplied,
 * enforces tight proximity (<= 80 DIP) to that verified off-edge anchor so drift onto secondary
 * monitors (e.g. left=1920, top=0) or mid-screen work-area clamping (e.g. left=320, top=240) is
 * caught while valid negative-coordinate or compact high-DPI anchors are preserved.
 */
export function isGhostBoundsSafe(bounds, { parkedBounds = null } = {}) {
  if (!bounds || typeof bounds !== "object") return true;
  const state = String(bounds.windowState || "").toLowerCase();
  if (state === "maximized" || state === "fullscreen") return false;
  if (state === "minimized") return true;

  const left = Number(bounds.left);
  const top = Number(bounds.top);
  if (parkedBounds && typeof parkedBounds === "object") {
    const pLeft = Number(parkedBounds.left);
    const pTop = Number(parkedBounds.top);
    if (Number.isFinite(pLeft) && Number.isFinite(pTop) && Number.isFinite(left) && Number.isFinite(top)) {
      return (
        Math.abs(left - pLeft) <= GHOST_ANCHOR_DRIFT_TOLERANCE_PX &&
        Math.abs(top - pTop) <= GHOST_ANCHOR_DRIFT_TOLERANCE_PX
      );
    }
  }

  if (Number.isFinite(top) && top >= -64 && top < 180) {
    // Reject any ghost window whose top tab-strip sits near the primary top edge unless shifted far horizontally
    if (!Number.isFinite(left) || (left > -600 && left < 600)) return false;
  }
  return true;
}

/**
 * Snapshot visible Chrome_WidgetWin_1 HWNDs, minimized (iconic) HWNDs, optional title-marker match,
 * and current foreground HWND on Windows (completely silent, windowsHide: true).
 */
export function snapshotChromeWindows({ titleMarker = "" } = {}) {
  if (process.platform !== "win32") {
    return { fg: "0", hwnds: new Set(), iconicHwnds: new Set(), matchedHwnd: null };
  }
  try {
    const safeMarker = typeof titleMarker === "string" ? titleMarker.replace(/[\r\n\0]+/g, "").slice(0, 120) : "";
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", LIST_CHROME_HWNDS_PS], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 8000,
      env: { ...process.env, GWB_TITLE_MARKER: safeMarker },
    }).trim();
    const [fg = "0", rest = "", iconicRest = "", matched = "0"] = out.split("|");
    return {
      fg,
      hwnds: new Set(rest.split(",").filter(Boolean)),
      iconicHwnds: new Set(iconicRest.split(",").filter(Boolean)),
      matchedHwnd: matched && matched !== "0" ? matched : null,
    };
  } catch {
    return { fg: "0", hwnds: new Set(), iconicHwnds: new Set(), matchedHwnd: null };
  }
}

export function validateWinHwndInput(hwnd) {
  if (hwnd === null || hwnd === undefined) return null;
  const raw = String(hwnd).trim();
  if (!/^-?\d+$/.test(raw) || raw === "0") return null;
  try {
    const bi = BigInt(raw);
    if (bi === 0n || bi < -9223372036854775808n || bi > 9223372036854775807n) return null;
    return bi.toString();
  } catch {
    return null;
  }
}

/**
 * Style a Chrome worker HWND as a click-through, invisible (alpha=1/255), non-taskbar,
 * non-Alt+Tab, non-focus-stealing, NON-MAXIMIZED, NON-TOPMOST (HWND_BOTTOM), off-edge window
 * anchored at the bottom-right corner of the lowest physical monitor (2x2 px on-monitor so DWM
 * never treats it as dead-space occluded in L-shaped multi-monitor setups and it never projects
 * >2px onto any adjacent staggered monitor).
 *
 * Key safety invariants:
 * 1. Enables Per-Monitor V2 DPI awareness for the cloaking thread and validates GetClassName ==
 *    "Chrome_WidgetWin_1" (plus non-foreground guard on re-cloak) so stale/recycled HWNDs can
 *    NEVER cloak another Win32 application or the user's active window.
 * 2. Applies WS_EX_TOOLWINDOW|WS_EX_LAYERED|WS_EX_TRANSPARENT|WS_EX_NOACTIVATE and alpha=1/255
 *    BEFORE SetWindowPlacement / ShowWindow(SW_SHOWNOACTIVATE) so zero opaque frame or taskbar
 *    button ever flashes, and avoids focus-stealing SW_RESTORE.
 * 3. Verifies IsZoomed == false, WS_EX_TOPMOST == false, and <=64px intersection against EVERY
 *    monitor in EnumDisplayMonitors; on any failure, immediately falls back to SW_MINIMIZE.
 */
export function cloakWorkerWindowHwnd(
  hwnd,
  prevFgHwnd = "0",
  { width = 1280, height = 860, rejectIfForeground = false } = {}
) {
  const safeHwnd = validateWinHwndInput(hwnd);
  if (process.platform !== "win32" || !safeHwnd) {
    return { ok: false, reason: "non-win32-or-missing-hwnd" };
  }
  const safePrev = validateWinHwndInput(prevFgHwnd) || "0";
  const safeW = Math.max(200, Math.min(8192, Math.trunc(Number(width) || 1280)));
  const safeH = Math.max(200, Math.min(8192, Math.trunc(Number(height) || 860)));
  const rejectFgFlag = rejectIfForeground ? "1" : "0";

  const ps = `
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class GwbWinCloak {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct WINDOWPLACEMENT {
    public int length;
    public int flags;
    public int showCmd;
    public POINT ptMinPosition;
    public POINT ptMaxPosition;
    public RECT rcNormalPosition;
  }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
  }
  public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
  [DllImport("user32.dll")] public static extern bool GetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);
  [DllImport("user32.dll")] public static extern bool SetWindowPlacement(IntPtr hWnd, ref WINDOWPLACEMENT lpwndpl);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint crKey, byte bAlpha, uint dwFlags);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);
  [DllImport("user32.dll")] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFO lpmi);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);

  private static List<RECT> GetMonitors() {
    var list = new List<RECT>();
    try {
      EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr hMon, IntPtr hdc, ref RECT rc, IntPtr data) => {
        MONITORINFO mi = new MONITORINFO();
        mi.cbSize = Marshal.SizeOf(typeof(MONITORINFO));
        if (GetMonitorInfo(hMon, ref mi)) list.Add(mi.rcMonitor);
        else list.Add(rc);
        return true;
      }, IntPtr.Zero);
    } catch {}
    return list;
  }

  private static bool IsOffAllMonitors(RECT r, List<RECT> mons, int vx, int vy, int vw, int vh) {
    if (mons != null && mons.Count > 0) {
      foreach (var m in mons) {
        int ix = Math.Max(0, Math.Min(r.Right, m.Right) - Math.Max(r.Left, m.Left));
        int iy = Math.Max(0, Math.Min(r.Bottom, m.Bottom) - Math.Max(r.Top, m.Top));
        if (ix > 64 && iy > 64) return false;
      }
      return true;
    }
    return (r.Top >= vy + vh - 64) || (r.Left >= vx + vw - 64);
  }

  private static void ApplyCloakStyles(IntPtr found) {
    // Apply layered alpha=1/255 + toolwindow + click-through + noactivate FIRST (before showing/restoring)
    int ex = GetWindowLong(found, -20);
    ex = (ex & ~0x00040000 & ~0x00000008) | 0x00000080 | 0x00080000 | 0x00000020 | 0x08000000;
    SetWindowLong(found, -20, ex);
    SetLayeredWindowAttributes(found, 0, 1, 2);
  }

  private static void ApplyPosition(IntPtr found, int tx, int ty, int w, int hgt) {
    ApplyCloakStyles(found);

    // Clear WS_MAXIMIZE (0x01000000) and WS_MINIMIZE (0x20000000) from GWL_STYLE
    int style = GetWindowLong(found, -16);
    SetWindowLong(found, -16, style & ~0x01000000 & ~0x20000000);

    // Clear WPF_RESTORETOMAXIMIZED and place normal frame at off-edge anchor without activating
    WINDOWPLACEMENT wp = new WINDOWPLACEMENT();
    wp.length = Marshal.SizeOf(typeof(WINDOWPLACEMENT));
    GetWindowPlacement(found, ref wp);
    wp.flags = 0;
    wp.showCmd = 4; // SW_SHOWNOACTIVATE (safe now because alpha=1 & TOOLWINDOW are already active)
    wp.rcNormalPosition = new RECT { Left = tx, Top = ty, Right = tx + w, Bottom = ty + hgt };
    SetWindowPlacement(found, ref wp);

    ApplyCloakStyles(found);
    ShowWindow(found, 4); // SW_SHOWNOACTIVATE
    SetWindowPos(found, new IntPtr(-2), tx, ty, w, hgt, 0x0030); // HWND_NOTOPMOST | SWP_NOACTIVATE | SWP_FRAMECHANGED
    SetWindowPos(found, new IntPtr(1), tx, ty, w, hgt, 0x0030);  // HWND_BOTTOM    | SWP_NOACTIVATE | SWP_FRAMECHANGED
  }

  public static string Apply(long h, long prev, int w, int hgt, bool rejectFg) {
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch {}
    IntPtr found = new IntPtr(h);
    if (!IsWindow(found)) return "ERR|invalid-hwnd";
    var cls = new StringBuilder(128);
    GetClassName(found, cls, 128);
    if (cls.ToString() != "Chrome_WidgetWin_1") return "ERR|class-mismatch:" + cls.ToString();
    IntPtr curFg = GetForegroundWindow();
    if (rejectFg && curFg == found) return "ERR|hwnd-is-active-foreground";

    int vx = GetSystemMetrics(76);
    int vy = GetSystemMetrics(77);
    int vw = GetSystemMetrics(78);
    int vh = GetSystemMetrics(79);
    if (vw <= 0 || vh <= 0) {
      vx = 0; vy = 0;
      vw = GetSystemMetrics(0);
      vh = GetSystemMetrics(1);
    }
    var mons = GetMonitors();
    int tx = vx + vw - 2;
    int ty = vy + vh - 2;
    if (mons.Count > 0) {
      // Anchor at the bottom-right pixel of the lowest physical monitor (tie-break rightmost):
      // guarantees 2x2 px sits on a real monitor (never dead space in L-shaped setups) and 0 overlap >2px on any monitor.
      RECT best = mons[0];
      for (int i = 1; i < mons.Count; i++) {
        RECT cand = mons[i];
        if (cand.Bottom > best.Bottom || (cand.Bottom == best.Bottom && cand.Right > best.Right)) {
          best = cand;
        }
      }
      tx = best.Right - 2;
      ty = best.Bottom - 2;
    }

    ApplyCloakStyles(found);
    ShowWindow(found, 0); // SW_HIDE while already alpha=1 before restyling placement
    // Scale logical DIP width/height to physical pixels under Per-Monitor V2 DPI so high-DPI
    // monitors (e.g. 4K at 175%-250%) keep a full ~1280x860 CSS desktop viewport instead of mobile width.
    int physW = w;
    int physH = hgt;
    try {
      uint dpi = GetDpiForWindow(found);
      if (dpi >= 96 && dpi <= 480) {
        physW = (int)Math.Round(w * (dpi / 96.0));
        physH = (int)Math.Round(hgt * (dpi / 96.0));
      }
    } catch {}
    ApplyPosition(found, tx, ty, physW, physH);

    bool zoomed = IsZoomed(found);
    bool topmost = (GetWindowLong(found, -20) & 0x00000008) != 0;
    RECT r;
    GetWindowRect(found, out r);
    bool offEdge = IsOffAllMonitors(r, mons, vx, vy, vw, vh);

    if (zoomed || topmost || !offEdge) {
      // Retry once via non-activating placement + SetWindowPos (never focus-stealing SW_RESTORE)
      ShowWindow(found, 0);
      ApplyPosition(found, tx, ty, physW, physH);
      zoomed = IsZoomed(found);
      topmost = (GetWindowLong(found, -20) & 0x00000008) != 0;
      GetWindowRect(found, out r);
      offEdge = IsOffAllMonitors(r, mons, vx, vy, vw, vh);
    }

    if (GetForegroundWindow() == found && prev != 0 && prev != h) {
      SetForegroundWindow(new IntPtr(prev));
    }

    if (zoomed || topmost || !offEdge) {
      // Fail-safe: NEVER leave an invisible window covering any monitor or tab strip
      SetWindowPos(found, new IntPtr(-2), tx, ty, physW, physH, 0x0013); // HWND_NOTOPMOST | SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE
      ShowWindow(found, 6); // SW_MINIMIZE
      if (GetForegroundWindow() == found && prev != 0 && prev != h) {
        SetForegroundWindow(new IntPtr(prev));
      }
      return string.Format("FALLBACK|zoomed={0},topmost={1},rect={2},{3},{4},{5},target={6},{7}",
        zoomed, topmost, r.Left, r.Top, r.Right, r.Bottom, tx, ty);
    }

    return string.Format("OK|{0}@{1},{2}|rect={3},{4},{5},{6}", h, tx, ty, r.Left, r.Top, r.Right, r.Bottom);
  }
}
"@
[GwbWinCloak]::Apply([long]$env:GWB_CLOAK_HWND, [long]$env:GWB_CLOAK_PREV_FG, [int]$env:GWB_CLOAK_W, [int]$env:GWB_CLOAK_H, ($env:GWB_CLOAK_REJECT_FG -eq '1'))
`;
  try {
    const out = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 8000,
      env: {
        ...process.env,
        GWB_CLOAK_HWND: safeHwnd,
        GWB_CLOAK_PREV_FG: safePrev,
        GWB_CLOAK_W: String(safeW),
        GWB_CLOAK_H: String(safeH),
        GWB_CLOAK_REJECT_FG: rejectFgFlag,
      },
    }).trim();
    if (out.startsWith("OK|")) {
      const parts = out.split("|");
      return { ok: true, hwnd: safeHwnd, pos: parts[1] || out, rect: parts[2] || null };
    }
    return { ok: false, hwnd: safeHwnd, reason: out || "ghost-cloak-failed" };
  } catch (err) {
    return { ok: false, hwnd: safeHwnd, reason: err?.message || String(err) };
  }
}
