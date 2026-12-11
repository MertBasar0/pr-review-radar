using System;
using System.Drawing;
using System.Windows;
using System.Windows.Forms;
using System.Windows.Interop;
using System.Windows.Media;

namespace PrReviewRadar.OdakSahnesi;

/// <summary>
/// Owns 440 DIP Compact <-> 1160 DIP Wide Studio layout transitions (760 DIP threshold),
/// per-monitor DPI working-area clamping, and magnetic screen-edge snapping.
/// </summary>
internal sealed class LayoutModeController
{
    public const double CompactWidthDip = 440.0;
    public const double WideWidthDip = 1160.0;
    public const double ThresholdDip = 760.0;
    public const double DefaultHeightDip = 840.0;
    public const double SnapDistanceDip = 14.0;

    private readonly Window _window;
    private bool _suppressSnap;

    public LayoutModeController(Window window)
    {
        _window = window;
    }

    public string CurrentMode => _window.ActualWidth > 0
        ? (_window.ActualWidth < ThresholdDip ? "compact" : "wide")
        : (_window.Width < ThresholdDip ? "compact" : "wide");

    public void ApplyInitialPlacement(string requestedMode)
    {
        _suppressSnap = true;
        try
        {
            double targetWidth = string.Equals(requestedMode, "wide", StringComparison.OrdinalIgnoreCase)
                ? WideWidthDip
                : CompactWidthDip;

            Rect workArea = GetCurrentMonitorWorkAreaDip();
            double targetHeight = Math.Min(DefaultHeightDip, Math.Max(560.0, workArea.Height - 40.0));
            targetWidth = Math.Min(targetWidth, Math.Max(CompactWidthDip, workArea.Width - 24.0));

            _window.Width = targetWidth;
            _window.Height = targetHeight;
            _window.Left = workArea.Right - targetWidth - 16.0;
            _window.Top = workArea.Top + Math.Max(16.0, (workArea.Height - targetHeight) / 2.0);
        }
        finally
        {
            _suppressSnap = false;
        }
    }

    public void ApplyMode(string modeOrToggle)
    {
        string target = string.Equals(modeOrToggle, "toggle", StringComparison.OrdinalIgnoreCase)
            ? (CurrentMode == "compact" ? "wide" : "compact")
            : (string.Equals(modeOrToggle, "wide", StringComparison.OrdinalIgnoreCase) ? "wide" : "compact");

        _suppressSnap = true;
        try
        {
            if (_window.WindowState == WindowState.Maximized)
            {
                _window.WindowState = WindowState.Normal;
            }

            Rect workArea = GetCurrentMonitorWorkAreaDip();
            double desiredWidth = target == "wide" ? WideWidthDip : CompactWidthDip;
            double clampedWidth = Math.Min(desiredWidth, Math.Max(CompactWidthDip, workArea.Width - 16.0));

            double rightEdge = _window.Left + _window.Width;
            bool anchoredNearRight = Math.Abs(workArea.Right - rightEdge) <= 48.0;

            _window.Width = clampedWidth;
            if (anchoredNearRight || _window.Left + clampedWidth > workArea.Right - 8.0)
            {
                _window.Left = Math.Max(workArea.Left + 8.0, workArea.Right - clampedWidth - 16.0);
            }
        }
        finally
        {
            _suppressSnap = false;
        }
    }

    public void SnapToMonitorEdgesIfClose()
    {
        if (_suppressSnap || _window.WindowState != WindowState.Normal) return;

        Rect workArea = GetCurrentMonitorWorkAreaDip();
        double newLeft = _window.Left;
        double newTop = _window.Top;

        if (Math.Abs(_window.Left - workArea.Left) <= SnapDistanceDip)
        {
            newLeft = workArea.Left;
        }
        else if (Math.Abs((_window.Left + _window.Width) - workArea.Right) <= SnapDistanceDip)
        {
            newLeft = workArea.Right - _window.Width;
        }

        if (Math.Abs(_window.Top - workArea.Top) <= SnapDistanceDip)
        {
            newTop = workArea.Top;
        }
        else if (Math.Abs((_window.Top + _window.Height) - workArea.Bottom) <= SnapDistanceDip)
        {
            newTop = workArea.Bottom - _window.Height;
        }

        if (Math.Abs(newLeft - _window.Left) > 0.5 || Math.Abs(newTop - _window.Top) > 0.5)
        {
            _suppressSnap = true;
            try
            {
                _window.Left = newLeft;
                _window.Top = newTop;
            }
            finally
            {
                _suppressSnap = false;
            }
        }
    }

    private Rect GetCurrentMonitorWorkAreaDip()
    {
        IntPtr hwnd = new WindowInteropHelper(_window).Handle;
        Screen screen = hwnd != IntPtr.Zero
            ? Screen.FromHandle(hwnd)
            : Screen.PrimaryScreen ?? Screen.AllScreens[0];

        DpiScale dpi = VisualTreeHelper.GetDpi(_window);
        double scaleX = dpi.DpiScaleX > 0 ? dpi.DpiScaleX : 1.0;
        double scaleY = dpi.DpiScaleY > 0 ? dpi.DpiScaleY : 1.0;

        Rectangle px = screen.WorkingArea;
        return new Rect(
            px.Left / scaleX,
            px.Top / scaleY,
            px.Width / scaleX,
            px.Height / scaleY);
    }
}
