using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

namespace PrReviewRadar.OdakSahnesi;

internal sealed record OpenHarnessWindowDto(
    string harnessKind,
    string processName,
    int pid,
    string windowTitle);

internal sealed record FocusHarnessResult(
    bool Ok,
    string Summary,
    string? MatchedWindowTitle);

/// <summary>
/// Win32 Desktop Window Discovery and Foreground Activator for active local coding harnesses
/// (Antigravity, Claude Desktop / Claude Code, Codex, and WSL / OpenClaw terminal sessions).
/// Only inspects and focuses already-open desktop windows; never spawns new processes.
/// </summary>
internal static class HarnessWindowActivator
{
    private const int SW_RESTORE = 9;

    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    private sealed record CandidateWindow(
        IntPtr Hwnd,
        string HarnessKind,
        string ProcessName,
        int Pid,
        string WindowTitle,
        bool IsDedicatedGui);

    private static List<CandidateWindow> EnumerateCandidateWindows()
    {
        var results = new List<CandidateWindow>();
        int selfPid = Environment.ProcessId;

        EnumWindows((hWnd, _) =>
        {
            if (!IsWindowVisible(hWnd)) return true;
            int len = GetWindowTextLength(hWnd);
            if (len <= 0) return true;

            var sb = new StringBuilder(Math.Min(len + 2, 512));
            if (GetWindowText(hWnd, sb, sb.Capacity) <= 0) return true;
            string title = sb.ToString().Trim();
            if (string.IsNullOrEmpty(title)) return true;

            GetWindowThreadProcessId(hWnd, out uint rawPid);
            int pid = (int)rawPid;
            if (pid <= 0 || pid == selfPid) return true;

            string procName;
            string? exePath = null;
            try
            {
                using Process proc = Process.GetProcessById(pid);
                procName = proc.ProcessName;
                if (string.Equals(procName, "ChatGPT", StringComparison.OrdinalIgnoreCase))
                {
                    try
                    {
                        exePath = proc.MainModule?.FileName;
                    }
                    catch
                    {
                        exePath = null;
                    }
                }
            }
            catch
            {
                return true;
            }

            (string? kind, bool dedicatedGui) = ClassifyProcess(procName, title, exePath);
            if (kind is not null)
            {
                results.Add(new CandidateWindow(hWnd, kind, procName, pid, title, dedicatedGui));
            }
            return true;
        }, IntPtr.Zero);

        return results;
    }

    private static (string? Kind, bool DedicatedGui) ClassifyProcess(
        string procName,
        string title,
        string? exePath)
    {
        if (procName.Equals("Antigravity", StringComparison.OrdinalIgnoreCase) ||
            procName.Equals("Antigravity IDE", StringComparison.OrdinalIgnoreCase))
        {
            return ("antigravity", true);
        }

        if (procName.Equals("claude", StringComparison.OrdinalIgnoreCase))
        {
            return ("claude", true);
        }

        if (procName.Equals("Codex", StringComparison.OrdinalIgnoreCase))
        {
            return ("codex", true);
        }

        if (procName.Equals("ChatGPT", StringComparison.OrdinalIgnoreCase) &&
            ((exePath is not null && exePath.Contains("OpenAI.Codex", StringComparison.OrdinalIgnoreCase)) ||
             title.Contains("Codex", StringComparison.OrdinalIgnoreCase)))
        {
            return ("codex", true);
        }

        if (procName.Equals("WindowsTerminal", StringComparison.OrdinalIgnoreCase) ||
            procName.Equals("wsl", StringComparison.OrdinalIgnoreCase) ||
            procName.Equals("openclaw", StringComparison.OrdinalIgnoreCase) ||
            procName.Equals("pwsh", StringComparison.OrdinalIgnoreCase) ||
            procName.Equals("powershell", StringComparison.OrdinalIgnoreCase) ||
            procName.Equals("cmd", StringComparison.OrdinalIgnoreCase))
        {
            if (title.Contains("claude", StringComparison.OrdinalIgnoreCase))
            {
                return ("claude", false);
            }
            if (title.Contains("codex", StringComparison.OrdinalIgnoreCase))
            {
                return ("codex", false);
            }
            return ("openclaw_terminal", false);
        }

        return (null, false);
    }

    public static List<OpenHarnessWindowDto> ListOpenHarnesses()
    {
        List<CandidateWindow> raw = EnumerateCandidateWindows();
        var list = new List<OpenHarnessWindowDto>(raw.Count);
        foreach (CandidateWindow w in raw)
        {
            list.Add(new OpenHarnessWindowDto(w.HarnessKind, w.ProcessName, w.Pid, w.WindowTitle));
        }
        return list;
    }

    public static FocusHarnessResult FocusWindow(
        string harnessKind,
        string? worktreeHint = null,
        string? numberHint = null,
        string? titleHint = null)
    {
        string normKind = (harnessKind ?? string.Empty).Trim().ToLowerInvariant();
        List<CandidateWindow> all = EnumerateCandidateWindows();

        CandidateWindow? best = null;
        int bestScore = -1;

        foreach (CandidateWindow cand in all)
        {
            bool directKindMatch = string.Equals(cand.HarnessKind, normKind, StringComparison.OrdinalIgnoreCase);
            bool wslTerminalFallback =
                !directKindMatch &&
                string.Equals(cand.HarnessKind, "openclaw_terminal", StringComparison.OrdinalIgnoreCase) &&
                (normKind == "claude" || normKind == "codex") &&
                (cand.WindowTitle.Contains("wsl", StringComparison.OrdinalIgnoreCase) ||
                 (!string.IsNullOrWhiteSpace(worktreeHint) &&
                  cand.WindowTitle.Contains(worktreeHint, StringComparison.OrdinalIgnoreCase)));

            if (!directKindMatch && !wslTerminalFallback) continue;

            int score = directKindMatch ? 25 : 5;
            if (cand.IsDedicatedGui) score += 20;

            if (!string.IsNullOrWhiteSpace(worktreeHint) &&
                worktreeHint.Length >= 3 &&
                cand.WindowTitle.Contains(worktreeHint, StringComparison.OrdinalIgnoreCase))
            {
                score += 120;
            }

            if (!string.IsNullOrWhiteSpace(numberHint) &&
                numberHint.Length >= 3 &&
                cand.WindowTitle.Contains(numberHint, StringComparison.OrdinalIgnoreCase))
            {
                score += 90;
            }

            if (!string.IsNullOrWhiteSpace(titleHint) &&
                titleHint.Length >= 3 &&
                cand.WindowTitle.Contains(titleHint, StringComparison.OrdinalIgnoreCase))
            {
                score += 60;
            }

            if (score > bestScore)
            {
                bestScore = score;
                best = cand;
            }
        }

        if (best is null)
        {
            return new FocusHarnessResult(
                Ok: false,
                Summary: $"{DisplayHarnessName(normKind)} penceresi şu an masaüstünde açık değil.",
                MatchedWindowTitle: null);
        }

        ActivateHwnd(best.Hwnd);
        string shortTitle = best.WindowTitle.Length > 52
            ? best.WindowTitle[..49] + "…"
            : best.WindowTitle;

        bool exactThreadAlreadyActive =
            string.IsNullOrWhiteSpace(titleHint) ||
            best.WindowTitle.Contains(titleHint, StringComparison.OrdinalIgnoreCase);

        string summaryText = exactThreadAlreadyActive
            ? $"{best.ProcessName} penceresi (\"{shortTitle}\") masaüstünde öne getirildi."
            : $"{best.ProcessName} öne getirildi — sol kenar çubuğundan \"{titleHint}\" sohbetini seçin.";

        return new FocusHarnessResult(
            Ok: true,
            Summary: summaryText,
            MatchedWindowTitle: best.WindowTitle);
    }

    private static void ActivateHwnd(IntPtr targetHwnd)
    {
        if (IsIconic(targetHwnd))
        {
            ShowWindow(targetHwnd, SW_RESTORE);
        }

        IntPtr fgHwnd = GetForegroundWindow();
        uint currentThread = GetCurrentThreadId();
        uint fgThread = fgHwnd != IntPtr.Zero
            ? GetWindowThreadProcessId(fgHwnd, out _)
            : 0;
        uint targetThread = GetWindowThreadProcessId(targetHwnd, out _);

        bool attachedFg = false;
        bool attachedTarget = false;
        try
        {
            if (fgThread != 0 && fgThread != currentThread)
            {
                attachedFg = AttachThreadInput(currentThread, fgThread, true);
            }
            if (targetThread != 0 && targetThread != currentThread && targetThread != fgThread)
            {
                attachedTarget = AttachThreadInput(currentThread, targetThread, true);
            }

            BringWindowToTop(targetHwnd);
            SetForegroundWindow(targetHwnd);
        }
        finally
        {
            if (attachedTarget)
            {
                AttachThreadInput(currentThread, targetThread, false);
            }
            if (attachedFg)
            {
                AttachThreadInput(currentThread, fgThread, false);
            }
        }
    }

    private static string DisplayHarnessName(string kind) => kind switch
    {
        "antigravity" => "Antigravity",
        "claude" => "Claude",
        "codex" => "Codex",
        "openclaw_terminal" => "OpenClaw / WSL Terminali",
        _ => "Asistan",
    };
}
