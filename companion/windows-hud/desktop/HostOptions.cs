using System;
using System.IO;

namespace PrReviewRadar.OdakSahnesi;

internal sealed class HostOptions
{
    public string HudRoot { get; init; } = string.Empty;
    public string SceneDistDir { get; init; } = string.Empty;
    public string SidecarScriptPath { get; init; } = string.Empty;
    public string DatabasePath { get; init; } = string.Empty;
    public string? ImportLegacyRoot { get; init; }
    public string? SyncSourceRoot { get; init; }
    public bool LiveMutations { get; init; }
    public bool RoboAvailable { get; init; } = true;
    public bool SeedDemoIfEmpty { get; init; } = true;
    public string InitialLayoutMode { get; init; } = "compact";
    public bool InitialTopmost { get; init; } = true;
    public bool StartInTray { get; init; }
    public bool ExitOnClose { get; init; }
    public bool EnableDevTools { get; init; }
    public bool SmokeTest { get; init; }
    public string? SmokeReportPath { get; init; }

    public static HostOptions Parse(string[] args)
    {
        string? explicitHudRoot = null;
        string? explicitDb = null;
        string? explicitLegacy = null;
        string? explicitSyncSource = null;
        bool hasExplicitLegacy = false;
        bool liveMutations = false;
        bool roboAvailable = true;
        bool seedDemo = true;
        string mode = "compact";
        bool topmost = true;
        bool startInTray = false;
        bool exitOnClose = false;
        bool devTools = false;
        bool smokeTest = false;
        string? smokeReport = null;

        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            switch (arg)
            {
                case "--hud-root" when i + 1 < args.Length:
                    explicitHudRoot = Path.GetFullPath(args[++i]);
                    break;
                case "--db" when i + 1 < args.Length:
                    explicitDb = args[++i];
                    break;
                case "--import-legacy" when i + 1 < args.Length:
                    explicitLegacy = args[++i];
                    hasExplicitLegacy = true;
                    break;
                case "--no-import-legacy":
                    explicitLegacy = null;
                    hasExplicitLegacy = true;
                    break;
                case "--sync-source" when i + 1 < args.Length:
                    explicitSyncSource = Path.GetFullPath(args[++i]);
                    break;
                case "--live-mutations":
                    liveMutations = true;
                    break;
                case "--robo-available" when i + 1 < args.Length:
                    string rv = args[++i].Trim().ToLowerInvariant();
                    roboAvailable = rv != "false" && rv != "0" && rv != "no" && rv != "off";
                    break;
                case "--no-seed-demo":
                    seedDemo = false;
                    break;
                case "--mode" when i + 1 < args.Length:
                    string m = args[++i].Trim().ToLowerInvariant();
                    mode = m == "wide" ? "wide" : "compact";
                    break;
                case "--topmost" when i + 1 < args.Length:
                    topmost = !string.Equals(args[++i], "false", StringComparison.OrdinalIgnoreCase);
                    break;
                case "--start-in-tray":
                    startInTray = true;
                    break;
                case "--exit-on-close":
                    exitOnClose = true;
                    break;
                case "--devtools":
                    devTools = true;
                    break;
                case "--smoke-test":
                    smokeTest = true;
                    exitOnClose = true;
                    break;
                case "--smoke-report" when i + 1 < args.Length:
                    smokeReport = Path.GetFullPath(args[++i]);
                    break;
            }
        }

        string hudRoot = explicitHudRoot ?? ResolveHudRoot();
        string sceneDist = Path.Combine(hudRoot, "scene", "dist");
        string sidecarScript = Path.Combine(hudRoot, "core", "rpc", "sidecar-main.ts");

        string dbPath = explicitDb
            ?? (smokeTest ? ":memory:" : Path.Combine(hudRoot, "state", "odak-sahnesi.sqlite"));

        string? legacyRoot = hasExplicitLegacy
            ? (string.IsNullOrWhiteSpace(explicitLegacy) ? null : Path.GetFullPath(explicitLegacy))
            : (Directory.Exists(Path.Combine(hudRoot, "state")) ? hudRoot : null);

        return new HostOptions
        {
            HudRoot = hudRoot,
            SceneDistDir = sceneDist,
            SidecarScriptPath = sidecarScript,
            DatabasePath = dbPath,
            ImportLegacyRoot = legacyRoot,
            SyncSourceRoot = explicitSyncSource ?? legacyRoot,
            LiveMutations = liveMutations && !smokeTest,
            RoboAvailable = roboAvailable,
            SeedDemoIfEmpty = seedDemo,
            InitialLayoutMode = mode,
            InitialTopmost = topmost,
            StartInTray = startInTray,
            ExitOnClose = exitOnClose,
            EnableDevTools = devTools,
            SmokeTest = smokeTest,
            SmokeReportPath = smokeReport,
        };
    }

    private static string ResolveHudRoot()
    {
        string baseDir = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        string? cursor = baseDir;
        for (int depth = 0; depth < 6 && !string.IsNullOrEmpty(cursor); depth++)
        {
            if (File.Exists(Path.Combine(cursor, "core", "rpc", "sidecar-main.ts")) &&
                Directory.Exists(Path.Combine(cursor, "scene")))
            {
                return cursor;
            }
            cursor = Path.GetDirectoryName(cursor);
        }
        return baseDir;
    }
}
