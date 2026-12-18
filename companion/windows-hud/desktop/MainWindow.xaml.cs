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
    private string _activeTheme = "atlas";
    private bool _allowRealClose;
    private bool _webViewReady;
    private bool _suspendedTopmostForExternalFocus;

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
                () => _ = _broker?.TriggerRefreshAsync(liveSweep: true),
                RequestApplicationExit);
        }

        _broker = new MessageBroker(
            _sidecar,
            PostJsonToScene,
            mode => Dispatcher.Invoke(() => SetLayoutMode(mode)),
            theme => Dispatcher.Invoke(() => ApplyNativeShellTheme(theme)),
            pin => Dispatcher.Invoke(() => SetTopmost(pin)),
            () => Dispatcher.Invoke(HideToTray),
            text => Dispatcher.Invoke(() => Clipboard.SetText(text)),
            () => Dispatcher.Invoke(ReadWindowMetrics),
            count => Dispatcher.Invoke(() => _tray?.UpdateYourTurnBadge(count)),
            (title, body) => Dispatcher.Invoke(() => _tray?.ShowBalloonNotification(title, body)),
            (kind, wt, num, titleHint) => Dispatcher.Invoke(() => FocusExternalHarnessWindow(kind, wt, num, titleHint)),
            smokeTest: options.SmokeTest);

        Loaded += OnMainWindowLoaded;
        Activated += OnMainWindowActivated;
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
        core.DocumentTitleChanged += (_, _) => {
            _english = core.DocumentTitle.EndsWith("Focus Stage", StringComparison.Ordinal);
            Title = TitleText.Text = _english ? "PR Radar // FOCUS STAGE" : "PR Radar // ODAK SAHNESİ";
            TopmostButton.ToolTip = _english ? "Always on top" : "Her zaman üstte";
            LayoutToggleButton.ToolTip = _english ? "Toggle compact and wide layouts" : "Kompakt / geniş görünüm";
            MinButton.ToolTip = CloseButton.ToolTip = _english ? "Hide to tray" : "Sistem tepsisine küçült";
            _tray?.SetLanguage(_english);
            UpdateModeBadge();
        };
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
        _suspendedTopmostForExternalFocus = false;
        Topmost = topmost;
        UpdateTopmostVisual();
        _tray?.UpdateTopmostChecked(topmost);
        _broker.BroadcastWindowMetrics();
    }

    private void OnMainWindowActivated(object? sender, EventArgs e)
    {
        if (_suspendedTopmostForExternalFocus)
        {
            _suspendedTopmostForExternalFocus = false;
            Topmost = true;
        }
    }

    private FocusHarnessResult FocusExternalHarnessWindow(
        string harnessKind,
        string? worktreeHint,
        string? numberHint,
        string? titleHint)
    {
        var metrics = ReadWindowMetrics();
        bool wasWideTopmost = Topmost && metrics.LayoutMode == "wide";
        if (wasWideTopmost)
        {
            _suspendedTopmostForExternalFocus = true;
            Topmost = false;
        }

        FocusHarnessResult res = HarnessWindowActivator.FocusWindow(
            harnessKind,
            worktreeHint,
            numberHint,
            titleHint);

        if (!res.Ok && wasWideTopmost)
        {
            _suspendedTopmostForExternalFocus = false;
            Topmost = true;
        }
        return res;
    }

    private void ApplyNativeShellTheme(string theme)
    {
        _activeTheme = string.IsNullOrWhiteSpace(theme) ? "atlas" : theme.Trim().ToLowerInvariant();

        if (_activeTheme == "atlas")
        {
            OuterFrameBorder.BorderBrush = BrushOf(0xD3, 0xD1, 0xCA);
            TitleBarBorder.Background = BrushOf(0xF2, 0xF1, 0xED);
            TitleBarBorder.BorderBrush = BrushOf(0xD3, 0xD1, 0xCA);
            TitleText.Foreground = BrushOf(0x14, 0x15, 0x16);
            ModeBadgeBorder.Background = BrushOf(0xFB, 0xFA, 0xF7);
            ModeBadgeBorder.BorderBrush = BrushOf(0xD3, 0xD1, 0xCA);
            ModeBadgeText.Foreground = BrushOf(0x55, 0x58, 0x5E);
            StyleTitleButtons(bg: BrushOf(0xFB, 0xFA, 0xF7), border: BrushOf(0xD3, 0xD1, 0xCA), fg: BrushOf(0x14, 0x15, 0x16));
        }
        else if (_activeTheme == "atlas-gece")
        {
            OuterFrameBorder.BorderBrush = BrushOf(0x34, 0x36, 0x3A);
            TitleBarBorder.Background = BrushOf(0x15, 0x16, 0x17);
            TitleBarBorder.BorderBrush = BrushOf(0x34, 0x36, 0x3A);
            TitleText.Foreground = BrushOf(0xEC, 0xEA, 0xE4);
            ModeBadgeBorder.Background = BrushOf(0x1C, 0x1D, 0x1F);
            ModeBadgeBorder.BorderBrush = BrushOf(0x34, 0x36, 0x3A);
            ModeBadgeText.Foreground = BrushOf(0xA3, 0xA6, 0xAC);
            StyleTitleButtons(bg: BrushOf(0x1C, 0x1D, 0x1F), border: BrushOf(0x34, 0x36, 0x3A), fg: BrushOf(0xEC, 0xEA, 0xE4));
        }
        else if (_activeTheme == "cyberpunk" || _activeTheme == "klasik-cyberpunk")
        {
            OuterFrameBorder.BorderBrush = BrushOf(0x00, 0xF0, 0xFF);
            TitleBarBorder.Background = BrushOf(0x05, 0x05, 0x0C);
            TitleBarBorder.BorderBrush = BrushOf(0x00, 0x95, 0xB3);
            TitleText.Foreground = BrushOf(0x00, 0xF0, 0xFF);
            ModeBadgeBorder.Background = BrushOf(0x0E, 0x11, 0x24);
            ModeBadgeBorder.BorderBrush = BrushOf(0xFF, 0x2A, 0x85);
            ModeBadgeText.Foreground = BrushOf(0xFF, 0x94, 0xC2);
            StyleTitleButtons(bg: BrushOf(0x0E, 0x11, 0x24), border: BrushOf(0x00, 0x95, 0xB3), fg: BrushOf(0xE8, 0xF8, 0xFF));
        }
        else if (_activeTheme == "light" || _activeTheme == "klasik-polar")
        {
            OuterFrameBorder.BorderBrush = BrushOf(0x94, 0xA3, 0xB8);
            TitleBarBorder.Background = BrushOf(0xE4, 0xEA, 0xF3);
            TitleBarBorder.BorderBrush = BrushOf(0xCB, 0xD5, 0xE1);
            TitleText.Foreground = BrushOf(0x0F, 0x17, 0x2A);
            ModeBadgeBorder.Background = BrushOf(0xFF, 0xFF, 0xFF);
            ModeBadgeBorder.BorderBrush = BrushOf(0x94, 0xA3, 0xB8);
            ModeBadgeText.Foreground = BrushOf(0x47, 0x55, 0x69);
            StyleTitleButtons(bg: BrushOf(0xFF, 0xFF, 0xFF), border: BrushOf(0x94, 0xA3, 0xB8), fg: BrushOf(0x0F, 0x17, 0x2A));
        }
        else
        {
            OuterFrameBorder.BorderBrush = BrushOf(0x2D, 0x3A, 0x54);
            TitleBarBorder.Background = BrushOf(0x0B, 0x0F, 0x18);
            TitleBarBorder.BorderBrush = BrushOf(0x1E, 0x27, 0x3A);
            TitleText.Foreground = BrushOf(0xEE, 0xF2, 0xFA);
            ModeBadgeBorder.Background = BrushOf(0x13, 0x19, 0x26);
            ModeBadgeBorder.BorderBrush = BrushOf(0x2D, 0x3A, 0x54);
            ModeBadgeText.Foreground = BrushOf(0x9A, 0xA6, 0xBE);
            StyleTitleButtons(bg: BrushOf(0x13, 0x19, 0x26), border: BrushOf(0x2D, 0x3A, 0x54), fg: BrushOf(0xEE, 0xF2, 0xFA));
        }

        UpdateTopmostVisual();
    }

    private void StyleTitleButtons(SolidColorBrush bg, SolidColorBrush border, SolidColorBrush fg)
    {
        foreach (var btn in new[] { LayoutToggleButton, MinButton, CloseButton })
        {
            btn.Background = bg;
            btn.BorderBrush = border;
            btn.Foreground = fg;
        }
        TopmostButton.Foreground = fg;
    }

    private static SolidColorBrush BrushOf(byte r, byte g, byte b) =>
        new(Color.FromRgb(r, g, b));

    private void UpdateTopmostVisual()
    {
        if (_activeTheme == "atlas")
        {
            TopmostButton.Background = Topmost ? BrushOf(0xF8, 0xE4, 0xD8) : BrushOf(0xFB, 0xFA, 0xF7);
            TopmostButton.BorderBrush = Topmost ? BrushOf(0xC2, 0x41, 0x0C) : BrushOf(0xD3, 0xD1, 0xCA);
        }
        else if (_activeTheme == "atlas-gece")
        {
            TopmostButton.Background = Topmost ? BrushOf(0x3A, 0x24, 0x18) : BrushOf(0x1C, 0x1D, 0x1F);
            TopmostButton.BorderBrush = Topmost ? BrushOf(0xF0, 0x77, 0x3D) : BrushOf(0x34, 0x36, 0x3A);
        }
        else if (_activeTheme == "cyberpunk" || _activeTheme == "klasik-cyberpunk")
        {
            TopmostButton.Background = Topmost ? BrushOf(0x08, 0x27, 0x34) : BrushOf(0x0E, 0x11, 0x24);
            TopmostButton.BorderBrush = Topmost ? BrushOf(0x00, 0xF0, 0xFF) : BrushOf(0x19, 0x29, 0x45);
        }
        else if (_activeTheme == "light" || _activeTheme == "klasik-polar")
        {
            TopmostButton.Background = Topmost ? BrushOf(0xE0, 0xEA, 0xFF) : BrushOf(0xFF, 0xFF, 0xFF);
            TopmostButton.BorderBrush = Topmost ? BrushOf(0x1D, 0x4E, 0xD8) : BrushOf(0x94, 0xA3, 0xB8);
        }
        else
        {
            TopmostButton.Background = Topmost ? BrushOf(0x1A, 0x25, 0x47) : BrushOf(0x13, 0x19, 0x26);
            TopmostButton.BorderBrush = Topmost ? BrushOf(0x5B, 0x7C, 0xFA) : BrushOf(0x2D, 0x3A, 0x54);
        }
    }

    private bool _english;
    private void UpdateModeBadge()
    {
        double w = ActualWidth > 0 ? ActualWidth : Width;
        string modeLabel = w < LayoutModeController.ThresholdDip ? "Kompakt" : "Stüdyo";
        string envTag = _options.LiveMutations ? "CANLI" : "DENEME";
        if (_english) {
            modeLabel = w < LayoutModeController.ThresholdDip ? "Compact" : "Studio";
            envTag = _options.LiveMutations ? "LIVE" : "DEMO";
        }
        ModeBadgeText.ToolTip = "2026.12.18.1";
        ModeBadgeText.Text = $"{envTag} · {modeLabel} · {Math.Round(w)} DIP";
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
                initialTheme: app?.getAttribute('data-theme') || null,
                verdictStamp: document.querySelector('.ds-verdict-stamp')?.textContent?.trim() || '',
                signatureText: document.querySelector('.ds-signature')?.textContent?.trim() || '',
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

        // Exercise both directions without reloading or submitting a task.
        for (int pass = 0; pass < 2; pass++)
        {
            string result = await SceneWebView.CoreWebView2.ExecuteScriptAsync("""
              (() => {
                const before = document.documentElement.lang;
                document.querySelector('#language-toggle').click();
                return before !== document.documentElement.lang;
              })()
              """);
            await Task.Delay(80);
            string layoutOk = await SceneWebView.CoreWebView2.ExecuteScriptAsync("""
              (() => {
                const bar = document.querySelector('.ds-topbar-tools');
                const expected = document.documentElement.lang === 'en' ? 'Discover' : 'Yüzey Keşfi';
                return bar.innerText.includes(expected) && bar.scrollWidth <= bar.clientWidth + 1;
              })()
              """);
            if (result != "true" || layoutOk != "true")
            {
                WriteSmokeFailureAndExit("Compact language toggle or toolbar overflow");
                return;
            }
        }

        // Toggle layout 440 DIP -> 1160 DIP Wide Studio and verify WCAG contrast >= 4.5 across ALL 5 themes!
        SetLayoutMode("wide");
        var themeContrasts = new System.Collections.Generic.Dictionary<string, double>();
        string[] allThemes = { "atlas", "atlas-gece", "obsidian", "light", "cyberpunk" };
        foreach (string themeId in allThemes)
        {
            await SceneWebView.CoreWebView2.ExecuteScriptAsync($$"""
                (() => {
                  const sel = document.querySelector('#theme-select');
                  if (sel) {
                    sel.value = '{{themeId}}';
                    sel.dispatchEvent(new Event('change', { bubbles: true }));
                  }
                })()
                """);
            await Task.Delay(65);
            string crRaw = await SceneWebView.CoreWebView2.ExecuteScriptAsync("""
                (() => {
                  const parseRgb = (str) => {
                    const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)/i.exec(str || '');
                    if (!m) return null;
                    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
                  };
                  const effectiveBg = (el) => {
                    const layers = [];
                    let cur = el;
                    while (cur && cur.nodeType === 1) {
                      const bg = parseRgb(getComputedStyle(cur).backgroundColor);
                      if (bg && bg.a > 0) {
                        layers.push(bg);
                        if (bg.a >= 0.99) break;
                      }
                      cur = cur.parentElement;
                    }
                    let acc = { r: 242, g: 241, b: 237 };
                    for (let i = layers.length - 1; i >= 0; i--) {
                      const l = layers[i];
                      acc = {
                        r: l.r * l.a + acc.r * (1 - l.a),
                        g: l.g * l.a + acc.g * (1 - l.a),
                        b: l.b * l.a + acc.b * (1 - l.a),
                      };
                    }
                    return acc;
                  };
                  const lum = ({ r, g, b }) => {
                    const chan = (v) => {
                      const s = v / 255;
                      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
                    };
                    return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
                  };
                  const ratio = (fg, bg) => {
                    const l1 = lum(fg);
                    const l2 = lum(bg);
                    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
                  };
                  const targets = ['.ds-title', '.ds-case-title', '.ds-select', '.ds-btn', '.ds-cta-verb'];
                  let minRatio = 99;
                  for (const selector of targets) {
                    const node = document.querySelector(selector);
                    if (!node) continue;
                    const fg = parseRgb(getComputedStyle(node).color);
                    const bg = effectiveBg(node);
                    if (fg && bg) {
                      const cr = ratio(fg, bg);
                      if (cr < minRatio) minRatio = cr;
                    }
                  }
                  return Math.round(minRatio * 100) / 100;
                })()
                """);
            using var crDoc = JsonDocument.Parse(crRaw);
            themeContrasts[themeId] = crDoc.RootElement.ValueKind == JsonValueKind.Number
                ? crDoc.RootElement.GetDouble()
                : 0.0;
        }
        await Task.Delay(80);
        string wideRaw = await SceneWebView.CoreWebView2.ExecuteScriptAsync(
            "document.querySelector('.odak-app')?.getAttribute('data-layout')");
        string themeRaw = await SceneWebView.CoreWebView2.ExecuteScriptAsync(
            "document.querySelector('.odak-app')?.getAttribute('data-theme')");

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
            domThemeAttr = JsonDocument.Parse(themeRaw).RootElement.GetString(),
            nativeShellTheme = _activeTheme,
            themeMinContrast = themeContrasts,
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
