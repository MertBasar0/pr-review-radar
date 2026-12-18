using System;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows;

namespace PrReviewRadar.OdakSahnesi;

public partial class App : Application
{
    private EventWaitHandle? _activation;
    private RegisteredWaitHandle? _wait;
    protected override void OnExit(ExitEventArgs e)
    {
        _wait?.Unregister(null);
        _activation?.Dispose();
        base.OnExit(e);
    }

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        HostOptions options = HostOptions.Parse(e.Args);
        if (options.LiveMutations)
        {
            string db = Path.GetFullPath(options.DatabasePath).ToUpperInvariant();
            string key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(db)));
            _activation = new EventWaitHandle(false, EventResetMode.AutoReset, @"Local\Radar-" + key, out bool first);
            if (!first)
            {
                _activation.Set();
                Shutdown();
                return;
            }
        }
        var window = new MainWindow(options);
        if (_activation != null)
            _wait = ThreadPool.RegisterWaitForSingleObject(_activation, (_, _) =>
                Dispatcher.InvokeAsync(() => {
                    window.Show();
                    if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
                    window.Activate();
                }), null, Timeout.Infinite, false);
        MainWindow = window;
        window.Show();
    }
}
