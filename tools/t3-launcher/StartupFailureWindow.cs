using System.Diagnostics;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace T3Launcher;

/// <summary>
/// A startup failure must be visible and must carry its own evidence. The tray launcher is a
/// windowless process, so a failed start used to look like a double-click that did nothing: the
/// port was already taken, the browser opened someone else's page, and no window ever appeared.
/// This window names the reason (and the process holding the port when that is the reason), shows
/// the server's own last words, and offers the full log for a report.
/// </summary>
internal sealed class StartupFailureWindow : Form
{
    private readonly string _summary;
    private readonly string _details;
    private readonly string? _logPath;

    private StartupFailureWindow(string title, string summary, string details, string? logPath)
    {
        _summary = summary;
        _details = details;
        _logPath = logPath;

        Text = title;
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        ShowInTaskbar = true;
        TopMost = true;
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(760, 480);
        Padding = new Padding(16);

        var layout = new TableLayoutPanel
        {
            Dock = DockStyle.Fill,
            ColumnCount = 1,
            RowCount = 4,
        };
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        layout.RowStyles.Add(new RowStyle(SizeType.Percent, 100f));
        layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        var heading = new Label
        {
            Text = title,
            AutoSize = true,
            Font = new Font(Font, FontStyle.Bold),
            Margin = new Padding(0, 0, 0, 8),
        };
        var body = new Label
        {
            Text = summary,
            AutoSize = true,
            MaximumSize = new Size(716, 0),
            Margin = new Padding(0, 0, 0, 8),
        };
        var text = new TextBox
        {
            Text = details,
            Multiline = true,
            ReadOnly = true,
            ScrollBars = ScrollBars.Both,
            WordWrap = false,
            Dock = DockStyle.Fill,
            BackColor = SystemColors.Window,
            Font = new Font("Consolas", 9f),
        };

        var buttons = new FlowLayoutPanel
        {
            FlowDirection = FlowDirection.RightToLeft,
            Dock = DockStyle.Fill,
            AutoSize = true,
            Margin = new Padding(0, 10, 0, 0),
        };
        var close = new Button { Text = "Close", DialogResult = DialogResult.OK, AutoSize = true };
        var copy = new Button { Text = "Copy details", AutoSize = true };
        copy.Click += (_, _) => CopyDetails();
        buttons.Controls.Add(close);
        buttons.Controls.Add(copy);
        if (!string.IsNullOrWhiteSpace(logPath))
        {
            var open = new Button { Text = "Open log", AutoSize = true };
            open.Click += (_, _) => OpenLog();
            buttons.Controls.Add(open);
        }

        layout.Controls.Add(heading, 0, 0);
        layout.Controls.Add(body, 0, 1);
        layout.Controls.Add(text, 0, 2);
        layout.Controls.Add(buttons, 0, 3);
        Controls.Add(layout);
        AcceptButton = close;
        CancelButton = close;
        // A launcher started with a hidden window state (a script or scheduled task) would have
        // Windows hide its first window; a failure must still be visible to a person.
        Shown += (_, _) =>
        {
            ShowWindow(Handle, ShowWindowCommand);
            Activate();
            BringToFront();
        };
    }

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr window, int command);

    private const int ShowWindowCommand = 5; // SW_SHOW

    public static void Show(string title, string summary, string details, string? logPath)
    {
        using var window = new StartupFailureWindow(title, summary, details, logPath);
        window.ShowDialog();
    }

    private void CopyDetails()
    {
        try
        {
            Clipboard.SetText(_summary + Environment.NewLine + Environment.NewLine + _details);
        }
        catch
        {
            // The clipboard can be held by another process; the window must still close.
        }
    }

    private void OpenLog()
    {
        try
        {
            if (_logPath != null && File.Exists(_logPath))
            {
                Process.Start(new ProcessStartInfo { FileName = _logPath, UseShellExecute = true });
            }
        }
        catch
        {
            // The log path is already in the details text.
        }
    }
}
