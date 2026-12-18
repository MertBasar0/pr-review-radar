using System;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace PrReviewRadar.OdakSahnesi;

internal sealed class TrayIconManager : IDisposable
{
    private readonly NotifyIcon _notifyIcon;
    private readonly ToolStripMenuItem _topmostItem;
    private Icon? _loadedIcon;
    private bool _disposed;

    public TrayIconManager(
        string hudRoot,
        bool initialTopmost,
        Action onToggleVisible,
        Action<string> onSelectMode,
        Action<bool> onToggleTopmost,
        Action onRefreshCases,
        Action onExitApplication)
    {
        string iconPath = Path.Combine(hudRoot, "pr-radar.ico");
        if (File.Exists(iconPath))
        {
            try
            {
                _loadedIcon = new Icon(iconPath);
            }
            catch
            {
                _loadedIcon = null;
            }
        }

        var menu = new ContextMenuStrip();

        var showHideItem = new ToolStripMenuItem("Odak Sahnesi'ni Göster / Gizle");
        showHideItem.Click += (_, _) => onToggleVisible();
        menu.Items.Add(showHideItem);

        menu.Items.Add(new ToolStripSeparator());

        var compactItem = new ToolStripMenuItem("Kompakt Mod (440 DIP)");
        compactItem.Click += (_, _) => onSelectMode("compact");
        menu.Items.Add(compactItem);

        var wideItem = new ToolStripMenuItem("Geniş Stüdyo (1160 DIP)");
        wideItem.Click += (_, _) => onSelectMode("wide");
        menu.Items.Add(wideItem);

        _topmostItem = new ToolStripMenuItem("Her Zaman Üstte (Topmost)")
        {
            Checked = initialTopmost,
            CheckOnClick = false,
        };
        _topmostItem.Click += (_, _) => onToggleTopmost(!_topmostItem.Checked);
        menu.Items.Add(_topmostItem);

        menu.Items.Add(new ToolStripSeparator());

        var refreshItem = new ToolStripMenuItem("Vakaları Yenile");
        refreshItem.Click += (_, _) => onRefreshCases();
        menu.Items.Add(refreshItem);

        var exitItem = new ToolStripMenuItem("Çıkış");
        exitItem.Click += (_, _) => onExitApplication();
        menu.Items.Add(exitItem);

        _notifyIcon = new NotifyIcon
        {
            Icon = _loadedIcon ?? SystemIcons.Application,
            Text = "PR Radar · Odak Sahnesi",
            ContextMenuStrip = menu,
            Visible = true,
        };

        _notifyIcon.MouseClick += (_, e) =>
        {
            if (e.Button == MouseButtons.Left)
            {
                onToggleVisible();
            }
        };
    }

    public void UpdateTopmostChecked(bool topmost)
    {
        if (_disposed) return;
        _topmostItem.Checked = topmost;
    }

    private bool _english;
    private int _count;
    public void SetLanguage(bool english)
    {
        _english = english;
        string[] names = english
          ? new[] { "Show / hide", "Compact (440 DIP)", "Studio (1160 DIP)", "Always on top", "Refresh cases", "Exit" }
          : new[] { "Göster / gizle", "Kompakt (440 DIP)", "Stüdyo (1160 DIP)", "Her zaman üstte", "Vakaları yenile", "Çıkış" };
        int index = 0;
        foreach (ToolStripItem item in _notifyIcon.ContextMenuStrip!.Items)
            if (item is ToolStripMenuItem) item.Text = names[index++];
        UpdateYourTurnBadge(_count);
    }

    public void UpdateYourTurnBadge(int yourTurnCount)
    {
        if (_disposed) return;
        string raw = yourTurnCount > 0
            ? $"PR Radar · Odak Sahnesi ({yourTurnCount} Sıra Sende)"
            : "PR Radar · Odak Sahnesi (Bekleyen sıra yok)";
        _count = yourTurnCount;
        if (_english) raw = $"PR Radar · Focus Stage ({yourTurnCount} your turn)";
        _notifyIcon.Text = raw.Length <= 63 ? raw : raw[..63];
    }

    public void ShowBalloonNotification(string title, string body)
    {
        if (_disposed || string.IsNullOrWhiteSpace(body)) return;
        string safeTitle = string.IsNullOrWhiteSpace(title) ? "PR Radar · Odak Sahnesi" : title;
        string safeBody = body.Length <= 240 ? body : body[..240];
        _notifyIcon.ShowBalloonTip(8000, safeTitle, safeBody, ToolTipIcon.Info);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _notifyIcon.Visible = false;
        _notifyIcon.Dispose();
        _loadedIcon?.Dispose();
    }
}
