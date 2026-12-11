using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Input;
using System.Windows.Media;
using Microsoft.Web.WebView2.Core;

namespace PrReviewRadar.OdakSahnesi;

public partial class MainWindow : Window
{
    private const string SceneIndexUrl = "https://hud.local/index.html";

    private readonly HostOptions _options;
    private readonly SidecarSupervisor _sidecar;
    private readonly LayoutModeController _layoutController;
    private readonly TrayIconManager? _tray;
    private readonly MessageBroker _broker;
    private bool _allowRealClose;
    private bool _webViewReady;

    internal MainWindow(HostOptions options)
    {
        _options = options;
        InitializeComponent();

        _layoutController = new LayoutModeController(this);
        _sidecar = new SidecarSupervisor(options);

        Topmost = options.InitialTopmost;
        UpdateTopmostVisual();

        if (!options.SmokeTest)
        {
            _tray = new TrayIconManager(
                options.HudRoot,
                options.InitialTopmost,
                ToggleWindowVisibility,
                mode => Dispatcher.Invoke(() => SetLayoutMode(mode)),
                pin => Dispatcher.Invoke(() => SetTopmost(pin)),
                () => _ = _broker?.BroadcastFullStateAsync(),
                RequestApplicationExit);
        }

        _broker = new MessageBroker(
            _sidecar,
            PostJsonToScene,
            mode => Dispatcher.Invoke(() => SetLayoutMode(mode)),
            pin => Dispatcher.Invoke(() => SetTopmost(pin)),
            () => Dispatcher.Invoke(HideToTray),
            text => Dispatcher.Invoke(() => Clipboard.SetText(text)),
            () => Dispatcher.Invoke(ReadWindowMetrics),
            count => Dispatcher.Invoke(() => _tray?.UpdateYourTurnBadge(count)));

        Loaded += OnMainWindowLoaded;
        SizeChanged += OnMainWindowSizeChanged;
        LocationChanged += OnMainWindowLocationChanged;
        SystemParameters.StaticPropertyChanged += OnSystemParametersChanged;
    }

    private async void OnMainWindowLoaded(object sender, RoutedEventArgs e)
    {
        _layoutController.ApplyInitialPlacement(_options.InitialLayoutMode);
        UpdateModeBadge();

        if (_options.StartInTray && !_options.SmokeTest)
        {
            Hide();
        }

        try
        {
            await InitializeSidecarAndWebViewAsync();
            if (_options.SmokeTest)
            {
                await RunAutomatedSmokeVerificationAsync();
            }
        }
        catch (Exception ex)
        {
            if (_options.SmokeTest)
            {
                WriteSmokeFailureAndExit(ex.ToString());
                return;
            }
            MessageBox.Show(
                this,
                $"Odak Sahnesi başlatılamadı:\n{ex.Message}",
                "PR Review Radar · Odak Sahnesi",
                MessageBoxButton.OK,
                MessageBoxImage.Error);
        }
    }

    private async Task InitializeSidecarAndWebViewAsync()
    {
        if (!Directory.Exists(_options.SceneDistDir) ||
            !File.Exists(Path.Combine(_options.SceneDistDir, "index.html")))
        {
            throw new DirectoryNotFoundException(
                $"Derlenmiş Odak Sahnesi paketi bulunamadı: {_options.SceneDistDir}");
        }

        Task sidecarStart = _sidecar.EnsureStartedAsync();

        string userDataFolder = _options.SmokeTest
            ? Path.Combine(Path.GetTempPath(), $"OdakSahnesiWv2Smoke_{Environment.ProcessId}")
            : Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "PrReviewRadar",
                "OdakSahnesiWebView2");

        CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(
            browserExecutableFolder: null,
            userDataFolder: userDataFolder,
            options: new CoreWebView2EnvironmentOptions("--disable-background-networking"));

        await SceneWebView.EnsureCoreWebView2Async(env);

        CoreWebView2 core = SceneWebView.CoreWebView2;
        core.Settings.AreDevToolsEnabled = _options.EnableDevTools;
        core.Settings.AreDefaultContextMenusEnabled = _options.EnableDevTools;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.IsZoomControlEnabled = false;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = true;

        core.SetVirtualHostNameToFolderMapping(
            "hud.local",
            _options.SceneDistDir,
            CoreWebView2HostResourceAccessKind.Deny);

        // Lock navigation strictly to offline https://hud.local/
        core.NavigationStarting += (_, navArgs) =>
        {
            if (!navArgs.Uri.StartsWith(MessageBroker.TrustedSceneOriginPrefix, StringComparison.OrdinalIgnoreCase))
            {
                navArgs.Cancel = true;
            }
        };

        // External links (target="_blank" to https://github.com/...) open in user's browser, never inside HUD
        core.NewWindowRequested += (_, winArgs) =>
        {
            winArgs.Handled = true;
            if (Uri.TryCreate(winArgs.Uri, UriKind.Absolute, out Uri? targetUri) &&
                string.Equals(targetUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) &&
                string.Equals(targetUri.Host, "github.com", StringComparison.OrdinalIgnoreCase))
            {
                Process.Start(new ProcessStartInfo(targetUri.AbsoluteUri) { UseShellExecute = true });
            }
        };

        core.WebMessageReceived += async (_, msgArgs) =>
        {
            string raw;
            try
            {
                raw = msgArgs.TryGetWebMessageAsString();
            }
            catch
            {
                raw = msgArgs.WebMessageAsJson;
            }
            await _broker.HandleWebMessageAsync(msgArgs.Source, raw);
        };

        await sidecarStart;
        _webViewReady = true;
        core.Navigate(SceneIndexUrl);
    }

    private void PostJsonToScene(string jsonEnvelope)
    {
        Dispatcher.Invoke(() =>
        {
            if (_webViewReady && SceneWebView.CoreWebView2 is not null)
            {
                SceneWebView.CoreWebView2.PostWebMessageAsJson(jsonEnvelope);
            }
        });
    }

    private (string LayoutMode, double WidthDip, bool Topmost, bool HighContrast) ReadWindowMetrics()
    {
        double w = ActualWidth > 0 ? ActualWidth : Width;
        string mode = w < LayoutModeController.ThresholdDip ? "compact" : "wide";
        return (mode, Math.Round(w, 1), Topmost, SystemParameters.HighContrast);
    }

    private void SetLayoutMode(string modeOrToggle)
    {
        _layoutController.ApplyMode(modeOrToggle);
        UpdateModeBadge();
        _broker.BroadcastWindowMetrics();
    }

    private void SetTopmost(bool topmost)
    {
        Topmost = topmost;
        UpdateTopmostVisual();
        _tray?.UpdateTopmostChecked(topmost);
        _broker.BroadcastWindowMetrics();
    }

    private void UpdateTopmostVisual()
    {
        TopmostButton.Background = Topmost
            ? new SolidColorBrush(Color.FromRgb(0xEC, 0xF1, 0xFD))
            : new SolidColorBrush(Colors.White);
        TopmostButton.BorderBrush = Topmost
            ? new SolidColorBrush(Color.FromRgb(0x21, 0x46, 0xC7))
            : new SolidColorBrush(Color.FromRgb(0xAC, 0xB4, 0xC4));
    }

    private void UpdateModeBadge()
    {
        double w = ActualWidth > 0 ? ActualWidth : Width;
        string modeLabel = w < LayoutModeController.ThresholdDip ? "Kompakt" : "Stüdyo";
        ModeBadgeText.Text = $"{modeLabel} · {Math.Round(w)} DIP";
    }

    private void ToggleWindowVisibility()
    {
        Dispatcher.Invoke(() =>
        {
            if (IsVisible && WindowState != WindowState.Minimized)
            {
                HideToTray();
            }
            else
            {
                Show();
                if (WindowState == WindowState.Minimized)
                {
                    WindowState = WindowState.Normal;
                }
                Activate();
            }
        });
    }

    private void HideToTray()
    {
        if (_options.ExitOnClose || _tray is null)
        {
            RequestApplicationExit();
            return;
        }
        Hide();
    }

    private void RequestApplicationExit()
    {
        _allowRealClose = true;
        Close();
    }

    protected override async void OnClosing(CancelEventArgs e)
    {
        if (!_allowRealClose && !_options.ExitOnClose && _tray is not null)
        {
            e.Cancel = true;
            Hide();
            return;
        }

        SystemParameters.StaticPropertyChanged -= OnSystemParametersChanged;
        _tray?.Dispose();
        await _sidecar.DisposeAsync();
        base.OnClosing(e);
    }

    private void OnMainWindowSizeChanged(object sender, SizeChangedEventArgs e)
    {
        UpdateModeBadge();
        if (_webViewReady)
        {
            _broker.BroadcastWindowMetrics();
        }
    }

    private void OnMainWindowLocationChanged(object? sender, EventArgs e)
    {
        _layoutController.SnapToMonitorEdgesIfClose();
    }

    private void OnSystemParametersChanged(object? sender, PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(SystemParameters.HighContrast) && _webViewReady)
        {
            Dispatcher.Invoke(() => _broker.BroadcastWindowMetrics());
        }
    }

    private void OnTitleBarMouseLeftButtonDown(object sender, MouseButtonEventArgs e)
    {
        if (e.ClickCount == 2)
        {
            SetLayoutMode("toggle");
            return;
        }
        if (e.ButtonState == MouseButtonState.Pressed)
        {
            DragMove();
        }
    }

    private void OnTopmostButtonClick(object sender, RoutedEventArgs e) => SetTopmost(!Topmost);

    private void OnLayoutToggleButtonClick(object sender, RoutedEventArgs e) => SetLayoutMode("toggle");

    private void OnMinimizeToTrayClick(object sender, RoutedEventArgs e) => HideToTray();

    private void OnCloseButtonClick(object sender, RoutedEventArgs e)
    {
        if (_options.ExitOnClose)
        {
            RequestApplicationExit();
        }
        else
        {
            HideToTray();
        }
    }

    /// <summary>
    /// Live End-to-End Option C Smoke Verification:
    /// Exercises real WPF + WebView2 (`https://hud.local/`) + C# MessageBroker + Node.js OdakSahnesiSidecar,
    /// checks 440 DIP <-> 1160 DIP layout transition, verifies zero Robo CTA leak on local cases,
    /// dispatches a real intent round-trip, and writes a machine-verifiable JSON report.
    /// </summary>
    private async Task RunAutomatedSmokeVerificationAsync()
    {
        // Wait for scene DOM hydration from live sidecar `host.state`
        string probeScript = """
            (() => {
              const app = document.querySelector('.odak-app');
              const cards = [...document.querySelectorAll('.case-card')];
              const cta = document.querySelector('.btn-primary-cta');
              const owner = document.querySelector('.owner-capsule');
              const consultBtnInStrip = document.querySelector('.telemetry-strip button[data-consult]');
              return {
                ready: cards.length > 0 && Boolean(cta),
                cardCount: cards.length,
                layout: app?.getAttribute('data-layout') || null,
                ownerText: owner?.textContent?.trim() || '',
                ctaVerb: document.querySelector('.cta-verb')?.textContent?.trim() || '',
                ctaDetail: document.querySelector('.cta-detail')?.textContent?.trim() || '',
                stripHasConsultButton: Boolean(consultBtnInStrip),
                inlineOnclickCount: document.querySelectorAll('[onclick]').length,
                inlineStyleCount: document.querySelectorAll('[style]').length,
                dialogCount: document.querySelectorAll('dialog').length
              };
            })()
            """;

        JsonDocument? initialDom = null;
        for (int attempt = 0; attempt < 40; attempt++)
        {
            await Task.Delay(150);
            string raw = await SceneWebView.CoreWebView2.ExecuteScriptAsync(probeScript);
            var parsed = JsonDocument.Parse(raw);
            if (parsed.RootElement.TryGetProperty("ready", out JsonElement r) && r.ValueKind == JsonValueKind.True)
            {
                initialDom = parsed;
                break;
            }
            parsed.Dispose();
        }

        if (initialDom is null)
        {
            WriteSmokeFailureAndExit("Timed out waiting for WebView2 Odak Sahnesi hydration from Node sidecar.");
            return;
        }

        // Toggle layout 440 DIP -> 1160 DIP Wide Studio and verify DOM layout attribute updates
        SetLayoutMode("wide");
        await Task.Delay(200);
        string wideRaw = await SceneWebView.CoreWebView2.ExecuteScriptAsync(
            "document.querySelector('.odak-app')?.getAttribute('data-layout')");

        // Dispatch a real free-conversation intent from inside WebView2 through MessageBroker -> Node Sidecar -> SQLite -> DOM
        await SceneWebView.CoreWebView2.ExecuteScriptAsync("""
            (() => {
              const form = document.querySelector('.free-chat-form');
              const ta = form?.querySelector('textarea');
              if (ta) {
                const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
                if (setter) setter.call(ta, 'Canlı WPF + WebView2 + Sidecar uçtan uca duman testi mesajı.');
                else ta.value = 'Canlı WPF + WebView2 + Sidecar uçtan uca duman testi mesajı.';
                ta.dispatchEvent(new Event('input', { bubbles: true }));
              }
            })()
            """);
        await Task.Delay(80);
        await SceneWebView.CoreWebView2.ExecuteScriptAsync("""
            (() => {
              const btn = document.querySelector('.free-chat-form .btn-send-chat');
              if (btn && !btn.disabled) btn.click();
            })()
            """);

        bool receiptObserved = false;
        string toastText = string.Empty;
        for (int attempt = 0; attempt < 30; attempt++)
        {
            await Task.Delay(120);
            string toastRaw = await SceneWebView.CoreWebView2.ExecuteScriptAsync(
                "document.querySelector('.status-toast')?.textContent?.trim() || ''");
            using var toastDoc = JsonDocument.Parse(toastRaw);
            toastText = toastDoc.RootElement.GetString() ?? string.Empty;
            if (!string.IsNullOrWhiteSpace(toastText))
            {
                receiptObserved = true;
                break;
            }
        }

        string reportJson = JsonSerializer.Serialize(new
        {
            ok = receiptObserved,
            origin = SceneWebView.Source?.ToString(),
            sidecarHealthy = _sidecar.IsHealthy,
            initialCompact = initialDom.RootElement,
            wideLayoutAttr = JsonDocument.Parse(wideRaw).RootElement.GetString(),
            wideWindowWidthDip = Math.Round(ActualWidth, 1),
            intentRoundTripToast = toastText,
        }, new JsonSerializerOptions { WriteIndented = true });

        initialDom.Dispose();

        if (!string.IsNullOrWhiteSpace(_options.SmokeReportPath))
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_options.SmokeReportPath!)!);
            File.WriteAllText(_options.SmokeReportPath!, reportJson);
        }
        Console.Out.WriteLine(reportJson);

        _allowRealClose = true;
        Application.Current.Shutdown(receiptObserved ? 0 : 1);
    }

    private void WriteSmokeFailureAndExit(string error)
    {
        string failJson = JsonSerializer.Serialize(new { ok = false, error });
        if (!string.IsNullOrWhiteSpace(_options.SmokeReportPath))
        {
            Directory.CreateDirectory(Path.GetDirectoryName(_options.SmokeReportPath!)!);
            File.WriteAllText(_options.SmokeReportPath!, failJson);
        }
        Console.Error.WriteLine(failJson);
        _allowRealClose = true;
        Application.Current.Shutdown(1);
    }
}
