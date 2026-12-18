using System.Runtime.InteropServices;
using System;
using System.Diagnostics;
using System.IO;

internal static class Program
{
    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int dwProcessId);

    [STAThread]
    private static int Main(string[] args)
    {
        string exePath = Environment.ProcessPath ?? AppContext.BaseDirectory;
        string baseDir = File.Exists(exePath)
            ? (Path.GetDirectoryName(exePath) ?? AppContext.BaseDirectory)
            : AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

        // Launcher lives either in <hudRoot> or <hudRoot>\bin
        string hudRoot = baseDir;
        string hostExe = Path.Combine(hudRoot, "bin", "odak-sahnesi", "OdakSahnesiHost.exe");
        if (!File.Exists(hostExe))
        {
            string parentDir = Path.GetFullPath(Path.Combine(baseDir, ".."));
            string parentHostExe = Path.Combine(parentDir, "bin", "odak-sahnesi", "OdakSahnesiHost.exe");
            if (File.Exists(parentHostExe))
            {
                hudRoot = parentDir;
                hostExe = parentHostExe;
            }
            else
            {
                return 2;
            }
        }

        string liveDb = Path.Combine(hudRoot, "state", "odak-sahnesi.sqlite");
        var psi = new ProcessStartInfo
        {
            FileName = hostExe,
            WorkingDirectory = hudRoot,
            UseShellExecute = false,
        };
        psi.ArgumentList.Add("--hud-root");
        psi.ArgumentList.Add(hudRoot);
        psi.ArgumentList.Add("--db");
        psi.ArgumentList.Add(liveDb);
        psi.ArgumentList.Add("--sync-source");
        psi.ArgumentList.Add(hudRoot);
        psi.ArgumentList.Add("--no-seed-demo");
        psi.ArgumentList.Add("--live-mutations");
        psi.ArgumentList.Add("--robo-available");
        psi.ArgumentList.Add("false");
        psi.ArgumentList.Add("--mode");
        psi.ArgumentList.Add("wide");
        psi.ArgumentList.Add("--topmost");
        psi.ArgumentList.Add("true");

        foreach (string arg in args)
        {
            if (string.Equals(arg, "--restart", StringComparison.OrdinalIgnoreCase)) continue;
            if (string.Equals(arg, "-StartHidden", StringComparison.OrdinalIgnoreCase))
            {
                psi.ArgumentList.Add("--start-in-tray");
                continue;
            }
            psi.ArgumentList.Add(arg);
        }

        AllowSetForegroundWindow(-1);
        using Process? proc = Process.Start(psi);
        if (proc is null)
        {
            return 1;
        }
        AllowSetForegroundWindow(proc.Id);
        return 0;
    }
}
