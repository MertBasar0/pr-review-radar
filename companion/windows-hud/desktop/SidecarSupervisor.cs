using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace PrReviewRadar.OdakSahnesi;

/// <summary>
/// Supervises the Node.js Core Sidecar (`core/rpc/sidecar-main.ts`) over stdio JSON-RPC 2.0
/// and binds the child process to a Win32 Kill-On-Close Job Object so zero orphan processes survive.
/// </summary>
internal sealed class SidecarSupervisor : IAsyncDisposable
{
    private static readonly HashSet<string> AllowedRpcMethods = new(StringComparer.Ordinal)
    {
        "ping",
        "cases.list",
        "cases.get",
        "cases.importLegacy",
        "radar.sweep",
        "intent.dispatch",
        "surface.get",
        "surface.analyze",
        "surface.startIssue",
        "automation.get",
        "automation.set",
        "automation.tick",
        "session.bindResume",
    };

    private readonly HostOptions _options;
    private readonly SemaphoreSlim _writeLock = new(1, 1);
    private readonly SemaphoreSlim _startLock = new(1, 1);
    private readonly ConcurrentDictionary<string, TaskCompletionSource<JsonDocument>> _pending = new();
    private Process? _process;
    private IntPtr _jobHandle = IntPtr.Zero;
    private long _nextId;
    private bool _disposed;

    public SidecarSupervisor(HostOptions options)
    {
        _options = options;
    }

    public bool IsHealthy => _process is { HasExited: false };

    public async Task EnsureStartedAsync(CancellationToken ct = default)
    {
        if (_disposed) throw new ObjectDisposedException(nameof(SidecarSupervisor));
        if (_process is { HasExited: false }) return;

        await _startLock.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_process is { HasExited: false }) return;
            StartProcess();
        }
        finally
        {
            _startLock.Release();
        }

        using JsonDocument pong = await CallInternalAsync("ping", null, allowRestart: false, ct).ConfigureAwait(false);
    }

    public async Task<JsonDocument> CallAsync(
        string method,
        object? parameters = null,
        CancellationToken ct = default)
    {
        if (!AllowedRpcMethods.Contains(method))
        {
            throw new InvalidOperationException($"RPC method '{method}' is not allowlisted.");
        }

        await EnsureStartedAsync(ct).ConfigureAwait(false);
        return await CallInternalAsync(method, parameters, allowRestart: true, ct).ConfigureAwait(false);
    }

    private async Task<JsonDocument> CallInternalAsync(
        string method,
        object? parameters,
        bool allowRestart,
        CancellationToken ct)
    {
        string id = $"rpc_{Interlocked.Increment(ref _nextId)}";
        var tcs = new TaskCompletionSource<JsonDocument>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending[id] = tcs;

        try
        {
            string payload = JsonSerializer.Serialize(new
            {
                jsonrpc = "2.0",
                id,
                method,
                @params = parameters ?? new { },
            });

            await _writeLock.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (_process is null || _process.HasExited)
                {
                    if (!allowRestart) throw new IOException("Sidecar process is not running.");
                    StartProcess();
                }

                await _process!.StandardInput.WriteLineAsync(payload.AsMemory(), ct).ConfigureAwait(false);
                await _process.StandardInput.FlushAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                _writeLock.Release();
            }

            int timeoutSeconds = method switch
            {
                "automation.tick" => 240,
                "intent.dispatch" or "surface.startIssue" or "automation.set" => 120,
                "radar.sweep" => 90,
                _ => 25,
            };
            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(TimeSpan.FromSeconds(timeoutSeconds));
            using CancellationTokenRegistration reg = timeoutCts.Token.Register(() =>
                tcs.TrySetException(new TimeoutException($"Sidecar RPC '{method}' timed out.")));

            return await tcs.Task.ConfigureAwait(false);
        }
        finally
        {
            _pending.TryRemove(id, out _);
        }
    }

    private void StartProcess()
    {
        CleanupProcess();

        if (!File.Exists(_options.SidecarScriptPath))
        {
            throw new FileNotFoundException("Odak Sahnesi core sidecar script not found.", _options.SidecarScriptPath);
        }

        var utf8NoBom = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
        var psi = new ProcessStartInfo
        {
            FileName = ResolveNodeExecutable(),
            WorkingDirectory = _options.HudRoot,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardInputEncoding = utf8NoBom,
            StandardOutputEncoding = utf8NoBom,
            StandardErrorEncoding = utf8NoBom,
        };

        psi.ArgumentList.Add(_options.SidecarScriptPath);
        psi.ArgumentList.Add("--hud-root");
        psi.ArgumentList.Add(_options.HudRoot);
        psi.ArgumentList.Add("--db");
        psi.ArgumentList.Add(_options.DatabasePath);
        psi.ArgumentList.Add("--robo-available");
        psi.ArgumentList.Add(_options.RoboAvailable ? "true" : "false");

        if (!string.IsNullOrWhiteSpace(_options.ImportLegacyRoot))
        {
            psi.ArgumentList.Add("--import-legacy");
            psi.ArgumentList.Add(_options.ImportLegacyRoot!);
        }

        if (!string.IsNullOrWhiteSpace(_options.SyncSourceRoot))
        {
            psi.ArgumentList.Add("--sync-source");
            psi.ArgumentList.Add(_options.SyncSourceRoot!);
        }

        if (_options.LiveMutations)
        {
            psi.ArgumentList.Add("--live-mutations");
        }

        if (_options.SeedDemoIfEmpty)
        {
            psi.ArgumentList.Add("--seed-demo-if-empty");
        }

        var proc = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start Node.js sidecar.");
        AttachKillOnCloseJob(proc);
        _process = proc;

        _ = Task.Run(() => PumpStdoutAsync(proc));
        _ = Task.Run(() => DrainStderrAsync(proc));
    }

    private async Task PumpStdoutAsync(Process proc)
    {
        try
        {
            while (!proc.HasExited)
            {
                string? line = await proc.StandardOutput.ReadLineAsync().ConfigureAwait(false);
                if (line is null) break;
                if (string.IsNullOrWhiteSpace(line)) continue;

                JsonDocument doc;
                try
                {
                    doc = JsonDocument.Parse(line);
                }
                catch
                {
                    continue;
                }

                if (doc.RootElement.TryGetProperty("id", out JsonElement idProp) &&
                    idProp.ValueKind == JsonValueKind.String)
                {
                    string? id = idProp.GetString();
                    if (id is not null && _pending.TryRemove(id, out var waiter))
                    {
                        waiter.TrySetResult(doc);
                        continue;
                    }
                }
                doc.Dispose();
            }
        }
        catch
        {
            // Process terminated.
        }
        finally
        {
            foreach (var kv in _pending)
            {
                if (_pending.TryRemove(kv.Key, out var waiter))
                {
                    waiter.TrySetException(new IOException("Node sidecar exited before replying."));
                }
            }
        }
    }

    private static async Task DrainStderrAsync(Process proc)
    {
        try
        {
            while (!proc.HasExited)
            {
                string? line = await proc.StandardError.ReadLineAsync().ConfigureAwait(false);
                if (line is null) break;
            }
        }
        catch
        {
            // Ignore stderr close on shutdown.
        }
    }

    private static string ResolveNodeExecutable()
    {
        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string standard = Path.Combine(pf, "nodejs", "node.exe");
        return File.Exists(standard) ? standard : "node";
    }

    private void AttachKillOnCloseJob(Process proc)
    {
        try
        {
            if (_jobHandle == IntPtr.Zero)
            {
                _jobHandle = CreateJobObjectW(IntPtr.Zero, null);
                if (_jobHandle != IntPtr.Zero)
                {
                    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION
                    {
                        BasicLimitInformation = new JOBOBJECT_BASIC_LIMIT_INFORMATION
                        {
                            // Allow detached clawhandoff workers to break away while keeping sidecar kill-on-close
                            LimitFlags = 0x00002000 | 0x00000800, // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK
                        },
                    };
                    int size = Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
                    IntPtr ptr = Marshal.AllocHGlobal(size);
                    try
                    {
                        Marshal.StructureToPtr(info, ptr, false);
                        SetInformationJobObject(_jobHandle, 9, ptr, (uint)size);
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(ptr);
                    }
                }
            }
            if (_jobHandle != IntPtr.Zero)
            {
                AssignProcessToJobObject(_jobHandle, proc.Handle);
            }
        }
        catch
        {
            // Non-fatal if already inside a restricted nested job container.
        }
    }

    private void CleanupProcess()
    {
        if (_process is null) return;
        try
        {
            if (!_process.HasExited)
            {
                _process.StandardInput.Close();
                if (!_process.WaitForExit(1500))
                {
                    _process.Kill(entireProcessTree: true);
                }
            }
        }
        catch
        {
            // Ignore teardown errors.
        }
        finally
        {
            _process.Dispose();
            _process = null;
        }
    }

    public ValueTask DisposeAsync()
    {
        if (_disposed) return ValueTask.CompletedTask;
        _disposed = true;
        CleanupProcess();
        if (_jobHandle != IntPtr.Zero)
        {
            CloseHandle(_jobHandle);
            _jobHandle = IntPtr.Zero;
        }
        _writeLock.Dispose();
        _startLock.Dispose();
        return ValueTask.CompletedTask;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string? lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }
}
