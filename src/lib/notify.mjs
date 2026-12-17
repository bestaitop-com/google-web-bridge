import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Best-effort native desktop notification (Windows Toast / macOS osascript / Linux notify-send).
 * Never throws; passes strings via environment variables or argv to avoid shell injection.
 */
export async function sendDesktopNotification({
  title = "google-web-bridge",
  body = "",
  platform = process.platform,
  execFn = execFileAsync,
  timeoutMs = 5000,
} = {}) {
  const safeTitle = String(title || "google-web-bridge").replace(/[\r\n]+/g, " ").trim().slice(0, 120);
  const safeBody = String(body || "").replace(/[\r\n]+/g, " ").trim().slice(0, 300);
  try {
    if (platform === "win32") {
      const psScript = [
        "$ErrorActionPreference = 'Stop'",
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null",
        "$t = [System.Security.SecurityElement]::Escape($env:GWB_NOTIFY_TITLE)",
        "$b = [System.Security.SecurityElement]::Escape($env:GWB_NOTIFY_BODY)",
        "$xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
        "$xml.LoadXml(\"<toast><visual><binding template='ToastText02'><text id='1'>$t</text><text id='2'>$b</text></binding></visual></toast>\")",
        "$toast = New-Object Windows.UI.Notifications.ToastNotification $xml",
        "$appId = $null",
        "try { $appId = (Get-StartApps | Where-Object { $_.AppID -like '*powershell.exe' } | Select-Object -First 1 -ExpandProperty AppID) } catch {}",
        "if (-not $appId) { $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe' }",
        "try { [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast) } catch { [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Windows PowerShell').Show($toast) }",
      ].join("; ");
      await execFn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
        {
          env: { ...process.env, GWB_NOTIFY_TITLE: safeTitle, GWB_NOTIFY_BODY: safeBody },
          timeout: timeoutMs,
          windowsHide: true,
        }
      );
      return { ok: true, channel: "win-toast" };
    }
    if (platform === "darwin") {
      const as = 'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run';
      await execFn("osascript", ["-e", as, safeTitle, safeBody], { timeout: timeoutMs });
      return { ok: true, channel: "macos-osascript" };
    }
    await execFn("notify-send", ["--app-name=google-web-bridge", safeTitle, safeBody], { timeout: timeoutMs });
    return { ok: true, channel: "linux-notify-send" };
  } catch (err) {
    return { ok: false, channel: platform, error: err?.message || String(err) };
  }
}
