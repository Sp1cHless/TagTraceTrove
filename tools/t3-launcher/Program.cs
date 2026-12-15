using System.Diagnostics;
using System.Drawing;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace T3Launcher;

/// <summary>
/// T3 tray launcher. Default mode binds only 127.0.0.1. The tray exposes an
/// explicit trusted-network LAN switch which restarts the owned server with
/// T3_ENABLE_LAN=true and T3_HOST=0.0.0.0. Open T3 and health checks always
/// use localhost; phone URLs are listed separately. Pass --lan for an explicit
/// LAN startup or --no-browser for smoke tests.
/// </summary>
internal static class Program
{
    private static string MutexName = "T3Launcher_TagTraceTrove_SingleInstance";
    private static int Port = 8765;
    private static int TlsPort = 8766;
    private static string DisplayName = "T3";
    private static string? ManagedDataDirectory;
    private static string? ManagedInstallRoot;
    private static readonly string RepoRoot =
        AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
    private static readonly string ServerDir = Path.Combine(RepoRoot, "apps", "server");
    private static readonly string TsxEntry = Path.Combine(ServerDir, "node_modules", "tsx", "dist", "cli.mjs");
    private static readonly string WebIndex = Path.Combine(RepoRoot, "apps", "web", "dist", "index.html");
    private static readonly string ServerLog = Path.Combine(RepoRoot, "t3-server.log");
    private static string LocalUrl => $"http://127.0.0.1:{Port}";

    private static NotifyIcon? _tray;
    private static ToolStripMenuItem? _lanToggleItem;
    private static ToolStripMenuItem? _mobileAddressesItem;
    private static Process? _server;
    private static string? _nodeExecutable;
    private static string? _startupLogPath;
    private static long _serverLogOffset;
    private static bool _noBrowser;
    private static bool _lanEnabled;

    [STAThread]
    private static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        // A smoke run must never block on a dialog; every failure still reaches the logs.
        _noBrowser = args.Any(value => string.Equals(value, "--no-browser", StringComparison.OrdinalIgnoreCase));
        try
        {
            _startupLogPath = LauncherPolicy.AppendStartupLog(
                RepoRoot,
                "Launcher starting: " + typeof(Program).Assembly.GetName().Version
                + " | " + (Environment.ProcessPath ?? RepoRoot));
            return MainCore(args);
        }
        catch (Exception error)
        {
            StopServer();
            _tray?.Dispose();
            return Fail("T3 could not start", error.Message,
                "Launcher exception:" + Environment.NewLine + error, _startupLogPath);
        }
    }

    private static int MainCore(string[] args)
    {
        LauncherOptions options = LauncherPolicy.ParseOptions(args);
        _noBrowser = options.NoBrowser;
        _lanEnabled = options.LanEnabled;

        // A distribution's first launch installs it; installed versions share a
        // separate data directory so replacing program files cannot replace a library.
        string installMarker = Path.Combine(RepoRoot, "installed.json");
        if (File.Exists(Path.Combine(RepoRoot, "release-manifest.json")) && !File.Exists(installMarker))
        {
            string statePath = Path.Combine(RepoRoot, "installation.json");
            using var release = System.Text.Json.JsonDocument.Parse(
                File.ReadAllText(Path.Combine(RepoRoot, "release-manifest.json")));
            if (File.Exists(statePath))
            {
                string? current = LauncherPolicy.InstalledProgramToLaunch(RepoRoot, File.ReadAllText(statePath), release.RootElement.GetProperty("version").GetString()!);
                if (current != null)
                {
                    var launch = new ProcessStartInfo(Path.Combine(current, "T3.exe")) { UseShellExecute = false, WorkingDirectory = current, CreateNoWindow = true };
                    foreach (string argument in args) launch.ArgumentList.Add(argument);
                    Process.Start(launch);
                    return 0;
                }
            }
            else if (release.RootElement.TryGetProperty("setupRequired", out var setupRequired) && setupRequired.ValueKind == System.Text.Json.JsonValueKind.True)
            {
                bool chinese = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
                return Fail(chinese ? "请使用 T3 安装程序" : "Use T3 Setup",
                    chinese ? "首次安装请运行 Windows Setup.exe。" : "Run the Windows Setup.exe to install T3.",
                    "This Windows ZIP is an update package.", _startupLogPath);
            }
            var setup = new ProcessStartInfo("powershell.exe")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                WorkingDirectory = RepoRoot,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = System.Text.Encoding.UTF8,
                StandardErrorEncoding = System.Text.Encoding.UTF8,
            };
            foreach (string value in new[] { "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                Path.Combine(RepoRoot, "Install.ps1"), "-InstallRoot", RepoRoot, "-BootstrapPid", Environment.ProcessId.ToString(), "-Start" }) setup.ArgumentList.Add(value);
            int installerExitCode = -1;
            string? log = null;
            using var progress = new InstallationProgressWindow(async report =>
            {
                (installerExitCode, log) = await RunInstallerAsync(setup, RepoRoot, report);
            });
            progress.ShowDialog();
            if (progress.Failure != null) throw progress.Failure;
            if (installerExitCode != 0)
            {
                MessageBox.Show("Installation failed. Details were saved." + Environment.NewLine
                    + "Log: " + (log ?? "t3-install.log / Diagnose.cmd") + Environment.NewLine
                    + "Run Diagnose.cmd to collect a report. Keep the current data folder.", "T3", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
            return 0;
        }
        if (File.Exists(installMarker))
        {
            try { ReadInstalledProfile(installMarker); }
            catch (Exception error)
            {
                MessageBox.Show("Invalid installation profile: " + error.Message, "T3", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }

        if (args.Contains("--exit", StringComparer.OrdinalIgnoreCase))
        {
            if (EventWaitHandle.TryOpenExisting(MutexName + "_Exit", out var signal))
            {
                using (signal) { signal.Set(); }
            }
            return 0;
        }

        if (!File.Exists(TsxEntry) || !Directory.Exists(ServerDir))
        {
            return Fail(
                "T3 could not start",
                "T3 files were not found next to this executable.",
                "Expected server entry: " + TsxEntry + Environment.NewLine
                + "Expected server folder: " + ServerDir + Environment.NewLine
                + "Keep T3.exe in the folder that contains apps\\ and tools\\.",
                _startupLogPath);
        }

        using var mutex = new Mutex(true, MutexName, out bool isFirstInstance);
        if (!isFirstInstance)
        {
            OpenBrowser();
            return 0;
        }
        if (IsPortOpen())
        {
            return Fail(
                "T3 could not start",
                $"Port {Port} is already in use.",
                $"T3 binds 127.0.0.1:{Port}, but another program currently owns that port, so no server was started."
                + Environment.NewLine + DescribePortOwner(TryFindListeningProcess(Port))
                + Environment.NewLine
                + "Close the program that owns the port (or ask its owner to use a different one), then start T3 again.",
                _startupLogPath);
        }
        if (ManagedDataDirectory != null && IsPortOpen(TlsPort))
        {
            return Fail(
                "T3 could not start",
                $"Phone port {TlsPort} is already in use.",
                $"{DisplayName} uses 127.0.0.1:{TlsPort} for the encrypted phone connection, so it did not start."
                + Environment.NewLine + DescribePortOwner(TryFindListeningProcess(TlsPort)),
                _startupLogPath);
        }

        // Each installed library has its own exit signal and owned process tree.
        using var dispatcher = new Control();
        _ = dispatcher.Handle;
        using var exitSignal = new EventWaitHandle(false, EventResetMode.AutoReset, MutexName + "_Exit");
        var exitWait = ThreadPool.RegisterWaitForSingleObject(exitSignal,
            (_, _) => dispatcher.BeginInvoke(new Action(Application.Exit)), null, Timeout.Infinite, true);

        _tray = BuildTray();
        Application.ApplicationExit += (_, _) => StopServer();

        _nodeExecutable = LauncherPolicy.FindCompatibleNode(RepoRoot, ServerDir);
        if (_nodeExecutable == null)
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string candidates = string.Join(Environment.NewLine,
                LauncherPolicy.NodeCandidates(RepoRoot, localAppData, Environment.GetEnvironmentVariable("PATH"))
                    .Select(candidate => "  " + candidate
                        + (File.Exists(candidate) ? " (present, but its better-sqlite3 could not be loaded)" : " (missing)")));
            LauncherPolicy.AppendStartupLog(RepoRoot, "No compatible Node.js runtime found");
            return Fail(
                "T3 could not start",
                "No compatible Node.js runtime was found.",
                "T3 needs a Node.js that can load the SQLite module installed next to the server. Checked:"
                + Environment.NewLine + candidates,
                ServerLog);
        }
        _startupLogPath = LauncherPolicy.AppendStartupLog(RepoRoot, "Node runtime: " + _nodeExecutable) ?? _startupLogPath;
        File.AppendAllText(ServerLog,
            $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] using Node.js: {_nodeExecutable}{Environment.NewLine}");

        // The served Web bundle must never be older than the source it is built from. A browser
        // holding the previous front end talks to the current API and fails on a field it does not
        // know, which reads as a broken page rather than as a stale build.
        if (!File.Exists(WebIndex))
        {
            Notify("First run: building the web UI (one-time, may take a minute)...");
        }
        if (!RunEnsureWebBuild(out string buildOutput))
        {
            return Fail(
                "T3 could not start",
                "The web UI could not be prepared.",
                "T3 would have served a missing or stale front end. Build output:"
                + Environment.NewLine + LauncherPolicy.Tail(buildOutput, 30),
                ServerLog);
        }
        _startupLogPath = LauncherPolicy.AppendStartupLog(RepoRoot, "Web build ready") ?? _startupLogPath;

        _serverLogOffset = CurrentServerLogLength();
        if (!StartServer(out string? startError))
        {
            return Fail(
                "T3 could not start",
                "The T3 server process could not be created.",
                startError ?? string.Empty,
                ServerLog);
        }
        _startupLogPath = LauncherPolicy.AppendStartupLog(
            RepoRoot, "Server process started: PID " + (_server?.Id.ToString() ?? "?")) ?? _startupLogPath;

        ServerWait wait = WaitForServer(TimeSpan.FromSeconds(25));
        if (wait != ServerWait.Ready)
        {
            int? owner = wait == ServerWait.ForeignListener ? TryFindListeningProcess(Port) : null;
            string reason = wait switch
            {
                ServerWait.Exited => "The server process exited before it started listening.",
                ServerWait.Timeout => "The server did not start listening within 25 seconds.",
                _ => $"Another program answered on 127.0.0.1:{Port} instead of T3.",
            };
            if (_server is { HasExited: true })
            {
                reason += " Exit code: " + SafeExitCode() + ".";
            }
            string details = (owner is null ? string.Empty : DescribePortOwner(owner) + Environment.NewLine)
                + "Last server output:" + Environment.NewLine + ReadServerLogTail();
            StopServer();
            return Fail("T3 failed to start", reason, details, ServerLog);
        }
        _startupLogPath = LauncherPolicy.AppendStartupLog(RepoRoot, "Ready at " + LocalUrl) ?? _startupLogPath;

        OpenBrowser();
        RefreshTrayState();
        Notify(RunningMessage());

        Application.Run();
        exitWait.Unregister(null);
        return 0;
    }

    internal static async Task<(int ExitCode, string? Log)> RunInstallerAsync(ProcessStartInfo setup,
        string root, Action<string> report)
    {
        using var installer = Process.Start(setup);
        if (installer == null) throw new InvalidOperationException("The installation process could not be created.");
        using var cancellation = new CancellationTokenSource();
        var output = new System.Text.StringBuilder();
        var errors = new System.Text.StringBuilder();
        var streams = Task.WhenAll(
            ReadInstallerStreamAsync(installer.StandardOutput, output, report, cancellation.Token),
            ReadInstallerStreamAsync(installer.StandardError, errors, null, cancellation.Token));
        LauncherPolicy.AppendStartupLog(root, "Installer running. Progress is recorded in t3-install.log.");
        await installer.WaitForExitAsync();
        // A newly launched child may inherit a stream handle; never wait indefinitely for EOF.
        if (await Task.WhenAny(streams, Task.Delay(2000)) != streams) cancellation.Cancel();
        await streams;
        int exitCode = installer.ExitCode;
        string? log = LauncherPolicy.AppendStartupLog(root, $"Installer exit={exitCode}{Environment.NewLine}{output}{Environment.NewLine}{errors}");
        return (exitCode, log);
    }

    private static async Task ReadInstallerStreamAsync(StreamReader reader, System.Text.StringBuilder output,
        Action<string>? report, CancellationToken cancellation)
    {
        try
        {
            string? line;
            while ((line = await reader.ReadLineAsync(cancellation)) != null)
            {
                output.AppendLine(line);
                report?.Invoke(line);
            }
        }
        catch (OperationCanceledException) { output.AppendLine("Output stream still open; see t3-install.log."); }
    }

    private static void ReadInstalledProfile(string marker)
    {
        using var document = System.Text.Json.JsonDocument.Parse(File.ReadAllText(marker));
        var profile = document.RootElement;
        string root = Path.GetFullPath(profile.GetProperty("installRoot").GetString()!).TrimEnd(Path.DirectorySeparatorChar);
        string data = Path.GetFullPath(profile.GetProperty("dataDirectory").GetString()!).TrimEnd(Path.DirectorySeparatorChar);
        if (!RepoRoot.StartsWith(Path.Combine(root, "versions") + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)
            || !data.Equals(Path.Combine(root, "data"), StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Program and data must belong to this installation.");
        for (string? path = data; path != null; path = Path.GetDirectoryName(path))
            if (Directory.Exists(path)) T3Paths.WindowsPathPolicy.AssertNoRedirect(path);
        Port = profile.TryGetProperty("port", out var port) ? port.GetInt32() : 8765;
        TlsPort = profile.TryGetProperty("tlsPort", out var tlsPort) ? tlsPort.GetInt32() : 8766;
        if (Port is < 1024 or > 65535 || TlsPort is < 1024 or > 65535 || Port == TlsPort)
            throw new InvalidOperationException("Invalid instance ports.");
        DisplayName = profile.TryGetProperty("displayName", out var name) ? name.GetString()! : "T3";
        if (string.IsNullOrWhiteSpace(DisplayName) || DisplayName.Length > 28)
            throw new InvalidOperationException("Invalid instance name.");
        ManagedDataDirectory = data;
        ManagedInstallRoot = root;
        Environment.SetEnvironmentVariable("T3_DATA_DIR", data);
        string identity = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes(data.ToUpperInvariant())));
        MutexName = "T3Launcher_TagTraceTrove_" + identity;
    }

    /// <summary>The icon compiled into this executable, which is T3's own artwork.</summary>
    private static Icon? LauncherIcon()
    {
        try
        {
            string? path = Environment.ProcessPath;
            return path is null ? null : Icon.ExtractAssociatedIcon(path);
        }
        catch
        {
            return null;
        }
    }

    private static NotifyIcon BuildTray()
    {
        var openItem = new ToolStripMenuItem("Open T3");
        openItem.Click += (_, _) => OpenBrowser();

        _lanToggleItem = new ToolStripMenuItem("Allow phone access (LAN)")
        {
            Checked = _lanEnabled,
            CheckOnClick = false,
        };
        _lanToggleItem.Click += (_, _) => SetLanMode(!_lanEnabled);

        _mobileAddressesItem = new ToolStripMenuItem("Mobile addresses");
        RefreshMobileAddressMenu();

        var firewallItem = new ToolStripMenuItem("Windows Firewall help");
        firewallItem.Click += (_, _) => ShowFirewallHelp();

        var exitItem = new ToolStripMenuItem("Exit");
        exitItem.Click += (_, _) =>
        {
            if (_tray != null) { _tray.Visible = false; }
            Application.Exit();
        };

        var menu = new ContextMenuStrip();
        menu.Items.Add(openItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(_lanToggleItem);
        menu.Items.Add(_mobileAddressesItem);
        menu.Items.Add(firewallItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(exitItem);

        var icon = new NotifyIcon
        {
            // The launcher's own artwork (the same one the exe carries), so the tray and the
            // taskbar cannot drift apart. Falls back to the system icon if it cannot be read.
            Icon = LauncherIcon() ?? SystemIcons.Application,
            Text = DisplayName + " - starting",
            ContextMenuStrip = menu,
            Visible = true,
        };
        icon.DoubleClick += (_, _) => OpenBrowser();
        return icon;
    }

    private static void SetLanMode(bool enabled)
    {
        if (enabled)
        {
            DialogResult answer = MessageBox.Show(
                "LAN access exposes this T3 library to devices on the current network."
                + Environment.NewLine + Environment.NewLine
                + "Enable it only on a trusted home network. T3 will not change Windows Firewall automatically."
                + Environment.NewLine + Environment.NewLine
                + "Continue?",
                "T3 - Enable LAN access",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Warning,
                MessageBoxDefaultButton.Button2);
            if (answer != DialogResult.Yes)
            {
                return;
            }
        }

        _lanEnabled = enabled;
        RefreshTrayState();
        StopServer();
        _serverLogOffset = CurrentServerLogLength();
        StartServer(out _);

        if (WaitForServer(TimeSpan.FromSeconds(25)) == ServerWait.Ready)
        {
            RefreshTrayState();
            if (_lanEnabled)
            {
                ShowLanAddresses();
            }
            else
            {
                Notify("LAN access is off. T3 is localhost-only.");
            }
            return;
        }

        if (_lanEnabled)
        {
            _lanEnabled = false;
            RefreshTrayState();
            StopServer();
            _serverLogOffset = CurrentServerLogLength();
            StartServer(out _);
            WaitForServer(TimeSpan.FromSeconds(25));
        }
        ReportFailure(
            "T3 could not switch mode",
            "The server did not restart with the requested network mode.",
            "Last server output:" + Environment.NewLine + ReadServerLogTail(),
            ServerLog);
        Notify("T3 failed to switch mode - see t3-server.log");
    }

    private static void RefreshTrayState()
    {
        if (_lanToggleItem != null)
        {
            _lanToggleItem.Checked = _lanEnabled;
        }
        if (_tray != null)
        {
            _tray.Text = DisplayName + (_lanEnabled ? " - LAN access enabled" : " - localhost only");
        }
        RefreshMobileAddressMenu();
    }

    private static void RefreshMobileAddressMenu()
    {
        if (_mobileAddressesItem == null) { return; }
        _mobileAddressesItem.DropDownItems.Clear();
        _mobileAddressesItem.Enabled = _lanEnabled;
        if (!_lanEnabled) { return; }

        IReadOnlyList<string> urls = CurrentMobileUrls();
        if (urls.Count == 0)
        {
            _mobileAddressesItem.DropDownItems.Add(new ToolStripMenuItem("No private IPv4 address found")
            {
                Enabled = false,
            });
            return;
        }

        foreach (string url in urls)
        {
            var addressItem = new ToolStripMenuItem(url);
            addressItem.Click += (_, _) => CopyMobileUrl(url);
            _mobileAddressesItem.DropDownItems.Add(addressItem);
        }
    }

    private static IReadOnlyList<string> CurrentMobileUrls()
    {
        return LauncherPolicy.MobileUrls(LauncherPolicy.FindPrivateIpv4Addresses(), Port);
    }

    private static void ShowLanAddresses()
    {
        IReadOnlyList<string> urls = CurrentMobileUrls();
        string addresses = urls.Count > 0
            ? string.Join(Environment.NewLine, urls)
            : "No private IPv4 address was found. Check that this PC is connected to your home Wi-Fi.";
        MessageBox.Show(
            "LAN access is enabled for this T3 session." + Environment.NewLine + Environment.NewLine
            + addresses + Environment.NewLine + Environment.NewLine
            + "On the phone, open one address while connected to the same Wi-Fi."
            + Environment.NewLine
            + "Right-click the T3 tray icon > Mobile addresses to copy an address."
            + Environment.NewLine
            + "Uncheck Allow phone access (LAN) before using an untrusted network.",
            "T3 - Phone access",
            MessageBoxButtons.OK,
            MessageBoxIcon.Information);
    }

    private static void CopyMobileUrl(string url)
    {
        try
        {
            Clipboard.SetText(url);
            Notify("Copied: " + url);
        }
        catch
        {
            Notify("Could not copy the mobile address.");
        }
    }

    private static void ShowFirewallHelp()
    {
        MessageBox.Show(
            "T3 never changes Windows Firewall automatically." + Environment.NewLine + Environment.NewLine
            + "If the phone cannot connect:" + Environment.NewLine
            + "1. Open Windows Security > Firewall & network protection."
            + Environment.NewLine
            + "2. Confirm the current Wi-Fi uses the Private network profile."
            + Environment.NewLine
            + "3. Choose Allow an app through firewall > Change settings."
            + Environment.NewLine
            + "4. Allow Node.js JavaScript Runtime on Private networks only."
            + Environment.NewLine + Environment.NewLine
            + "Do not enable T3 or Node.js on Public networks.",
            "T3 - Windows Firewall",
            MessageBoxButtons.OK,
            MessageBoxIcon.Information);
    }

    private static string RunningMessage()
    {
        if (!_lanEnabled)
        {
            return "T3 is running at " + LocalUrl + Environment.NewLine
                + "Right-click the tray icon to stop it or enable phone access.";
        }

        IReadOnlyList<string> urls = CurrentMobileUrls();
        string mobile = urls.Count > 0 ? urls[0] : "No private IPv4 address found";
        return "T3 LAN access is enabled." + Environment.NewLine
            + mobile + Environment.NewLine
            + "Use only on a trusted home network.";
    }

    /// <summary>
    /// Rebuilds the Web bundle when the source has moved past it, by asking
    /// <c>tools/ensure-web-build.mjs</c> — which owns that decision so this launcher and T3.bat
    /// cannot come to different conclusions about whether the front end is current.
    ///
    /// An installed payload has no Web sources and no such script: its bundle is the frozen one the
    /// release shipped, so a missing script is a successful no-op rather than a failure.
    /// </summary>
    private static bool RunEnsureWebBuild(out string output)
    {
        output = string.Empty;
        var script = Path.Combine(RepoRoot, "tools", "ensure-web-build.mjs");
        if (!File.Exists(script))
        {
            File.AppendAllText(ServerLog,
                $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] no web build guard here; serving the shipped front end{Environment.NewLine}");
            return true;
        }
        try
        {
            var start = new ProcessStartInfo
            {
                FileName = _nodeExecutable!,
                WorkingDirectory = RepoRoot,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            start.ArgumentList.Add(script);
            LauncherPolicy.PrependExecutableDirectory(start, _nodeExecutable!);
            using var build = Process.Start(start);
            if (build == null)
            {
                output = "The web build process could not be created.";
                return false;
            }
            output = build.StandardOutput.ReadToEnd() + build.StandardError.ReadToEnd();
            build.WaitForExit();
            File.AppendAllText(ServerLog,
                $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] web build exit={build.ExitCode}{Environment.NewLine}{output}{Environment.NewLine}");
            return build.ExitCode == 0 && File.Exists(WebIndex);
        }
        catch (Exception error)
        {
            output = error.ToString();
            File.AppendAllText(ServerLog, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] web build error: {error}{Environment.NewLine}");
            return false;
        }
    }

    private static bool StartServer(out string? failure)
    {
        failure = null;
        var start = new ProcessStartInfo
        {
            FileName = _nodeExecutable!,
            WorkingDirectory = ServerDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
        };
        start.ArgumentList.Add("--import");
        start.ArgumentList.Add("tsx");
        start.ArgumentList.Add("src/http/server-cli.ts");
        start.Environment["T3_PORT"] = Port.ToString();
        start.Environment["T3_TLS_PORT"] = TlsPort.ToString();
        start.Environment["T3_LAUNCHER_CONTROL"] = "1";
        if (ManagedInstallRoot != null)
        {
            start.Environment["T3_MANAGED_INSTALL_ROOT"] = ManagedInstallRoot;
            start.Environment["T3_MANAGED_PROGRAM"] = RepoRoot;
            start.Environment["T3_MANAGED_VERSION"] = Path.GetFileName(RepoRoot);
        }
        if (ManagedDataDirectory != null)
        {
            start.Environment["T3_DATA_DIR"] = ManagedDataDirectory;
            start.Environment["T3_DB_NAME"] = "library.db";
            start.Environment["T3_PAIRING_CONFIG_DIR"] = Path.Combine(ManagedDataDirectory, "private-authorization");
            start.Environment["SITEPROBE_HOME"] = Path.Combine(ManagedDataDirectory, "siteprobe");
            start.Environment["T3_SITEPROBE_TOOL"] = Path.Combine(RepoRoot, "siteprobe");
            start.Environment["T3_STATIC_ROOT"] = Path.Combine(RepoRoot, "apps", "web", "dist");
            start.Environment.Remove("T3_PAIRED_HOST");
        }
        LauncherPolicy.PrependExecutableDirectory(start, _nodeExecutable!);
        string openssl = Path.Combine(RepoRoot, "tools", "openssl");
        if (Directory.Exists(openssl))
        {
            start.Environment["PATH"] = openssl + Path.PathSeparator + start.Environment["PATH"];
            start.Environment["OPENSSL_CONF"] = Path.Combine(openssl, "openssl.cnf");
        }
        string python = Path.Combine(RepoRoot, "siteprobe", ".venv", "Scripts", "python.exe");
        if (File.Exists(python)) start.Environment["SITEPROBE_PYTHON"] = python;
        string browsers = Path.Combine(RepoRoot, "tools", "playwright");
        if (Directory.Exists(browsers)) start.Environment["PLAYWRIGHT_BROWSERS_PATH"] = browsers;
        bool allowMobile = LauncherPolicy.AutoAllowMobileConnection(
            LauncherPolicy.SystemSettingsPath(ServerDir, Environment.GetEnvironmentVariable("T3_DATA_DIR")));
        if (!allowMobile)
        {
            File.AppendAllText(ServerLog, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] phone access is off in the desktop's System settings; not advertising a pairing address{Environment.NewLine}");
        }
        LauncherPolicy.ApplyServerEnvironment(start, _lanEnabled, allowMobile);
        try
        {
            using var maintenance = ManagedInstallRoot == null ? null : File.Open(
                Path.Combine(ManagedInstallRoot, ".maintenance.lock"), FileMode.OpenOrCreate, FileAccess.Read, FileShare.ReadWrite);
            _server = Process.Start(start);
            if (_server == null)
            {
                failure = "The server process could not be created.";
                return false;
            }
            _server.EnableRaisingEvents = true;
            _ = PumpAsync(_server.StandardOutput);
            _ = PumpAsync(_server.StandardError);
            return true;
        }
        catch (Exception error)
        {
            failure = "The server process could not be created: " + error.Message;
            File.AppendAllText(ServerLog, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] start error: {error}{Environment.NewLine}");
            return false;
        }
    }

    private static async Task PumpAsync(StreamReader reader)
    {
        try
        {
            string? line;
            while ((line = await reader.ReadLineAsync()) != null)
            {
                File.AppendAllText(ServerLog, $"[{DateTime.Now:HH:mm:ss}] {line}{Environment.NewLine}");
            }
        }
        catch
        {
            // Logging must never crash the launcher.
        }
    }

    private static void StopServer()
    {
        if (_server == null) { return; }
        try
        {
            if (!_server.HasExited)
            {
                _server.StandardInput.WriteLine("stop");
                _server.StandardInput.Flush();
                _server.WaitForExit(8000);
            }
        }
        catch (InvalidOperationException) { }
        catch (IOException) { }
        LauncherPolicy.StopProcessTree(_server);
        _server.Dispose();
        _server = null;
    }

    private enum ServerWait { Ready, Exited, Timeout, ForeignListener }

    private static ServerWait WaitForServer(TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            if (_server is { HasExited: true }) { return ServerWait.Exited; }
            if (IsPortOpen())
            {
                // A listener that is not the server we just started belongs to someone else.
                // Opening the browser onto it is exactly the silent failure this launcher used
                // to have when a foreign program already owned the port.
                if (_server == null) { return ServerWait.Ready; }
                int? owner = TryFindListeningProcess(Port);
                if (owner is null || IsProcessTreeMember(owner.Value, _server.Id)) { return ServerWait.Ready; }
                return ServerWait.ForeignListener;
            }
            // The server boots on its own process; keep this one answering the
            // tray so a slow start never looks like a hang.
            Application.DoEvents();
            Thread.Sleep(250);
        }
        return _server is { HasExited: true } ? ServerWait.Exited : ServerWait.Timeout;
    }

    private static bool IsPortOpen(int? requestedPort = null)
    {
        try
        {
            using var client = new TcpClient();
            var task = client.ConnectAsync("127.0.0.1", requestedPort ?? Port);
            return task.Wait(400) && client.Connected;
        }
        catch
        {
            return false;
        }
    }

    /// <summary>The PID holding the port, so a failure can name what to close.</summary>
    private static int? TryFindListeningProcess(int port)
    {
        try
        {
            var start = new ProcessStartInfo("netstat.exe", "-ano -p TCP")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            using var process = Process.Start(start);
            if (process == null) { return null; }
            string output = process.StandardOutput.ReadToEnd();
            process.WaitForExit(3000);
            return LauncherPolicy.ListeningProcessId(output, port);
        }
        catch
        {
            return null;
        }
    }

    private const uint SnapshotProcesses = 0x00000002;
    private const int EntryPathLength = 260;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessEntry
    {
        public uint Size;
        public uint Usage;
        public uint ProcessId;
        public IntPtr DefaultHeapId;
        public uint ModuleId;
        public uint Threads;
        public uint ParentProcessId;
        public int PriorityClassBase;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = EntryPathLength)]
        public string Executable;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    /// <summary>
    /// Whether a process belongs to the tree rooted at <paramref name="rootId"/>. The launcher
    /// starts the local tsx CLI, which runs the app in a child Node process, so the listener is
    /// not the direct child; comparing only the direct PID made a healthy start look foreign.
    /// </summary>
    private static bool IsProcessTreeMember(int processId, int rootId)
    {
        if (processId == rootId) { return true; }
        var parents = new Dictionary<int, int>();
        IntPtr snapshot = CreateToolhelp32Snapshot(SnapshotProcesses, 0);
        if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1)) { return false; }
        try
        {
            var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf<ProcessEntry>() };
            if (Process32First(snapshot, ref entry))
            {
                do
                {
                    parents[(int)entry.ProcessId] = (int)entry.ParentProcessId;
                } while (Process32Next(snapshot, ref entry));
            }
        }
        finally
        {
            CloseHandle(snapshot);
        }
        int current = processId;
        for (int depth = 0; depth < 64; depth++)
        {
            if (!parents.TryGetValue(current, out int parent) || parent == 0) { return false; }
            if (parent == rootId) { return true; }
            current = parent;
        }
        return false;
    }

    private static string DescribePortOwner(int? processId)
    {        if (processId is null)
        {
            return "The owning process could not be identified; Windows reported no listener for the port.";
        }
        string name = "unknown";
        string? executable = null;
        try
        {
            using var owner = Process.GetProcessById(processId.Value);
            name = owner.ProcessName;
            try { executable = owner.MainModule?.FileName; } catch { /* protected process */ }
        }
        catch
        {
            // The owner exited between the netstat read and this lookup.
        }
        string text = $"Port owner: {name} (PID {processId})";
        if (!string.IsNullOrWhiteSpace(executable))
        {
            text += Environment.NewLine + "Executable: " + executable;
        }
        return text;
    }

    private static long CurrentServerLogLength()
    {
        try { return File.Exists(ServerLog) ? new FileInfo(ServerLog).Length : 0; }
        catch { return 0; }
    }

    /// <summary>Only this launch's output, so an old error cannot be mistaken for the new one.</summary>
    private static string ReadServerLogTail(int maxLines = 30)
    {
        try
        {
            if (!File.Exists(ServerLog)) { return "(the server log does not exist)"; }
            using var stream = new FileStream(ServerLog, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            long start = Math.Min(_serverLogOffset, stream.Length);
            stream.Seek(start, SeekOrigin.Begin);
            using var reader = new StreamReader(stream, Encoding.UTF8);
            string tail = LauncherPolicy.Tail(reader.ReadToEnd(), maxLines);
            return string.IsNullOrWhiteSpace(tail) ? "(the server wrote no output)" : tail;
        }
        catch (Exception error)
        {
            return "(could not read the server log: " + error.Message + ")";
        }
    }

    private static string SafeExitCode()
    {
        try { return _server?.ExitCode.ToString() ?? "unknown"; }
        catch { return "unknown"; }
    }

    private static string BuildDiagnostics(string summary, string details)
    {
        var text = new StringBuilder();
        text.AppendLine(summary);
        if (!string.IsNullOrWhiteSpace(details))
        {
            text.AppendLine();
            text.AppendLine(details);
        }
        text.AppendLine();
        text.AppendLine("--- environment ---");
        text.AppendLine("Launcher: " + typeof(Program).Assembly.GetName().Version);
        text.AppendLine("Executable: " + (Environment.ProcessPath ?? Path.Combine(RepoRoot, "T3.exe")));
        text.AppendLine("Mode: " + (ManagedDataDirectory == null ? "repository (desktop)" : "installed"));
        text.AppendLine("Root: " + RepoRoot);
        if (ManagedDataDirectory != null) { text.AppendLine("Data: " + ManagedDataDirectory); }
        text.AppendLine("HTTP port: " + Port
            + (ManagedDataDirectory == null ? string.Empty : " | phone TLS port: " + TlsPort));
        text.AppendLine("Node: " + (_nodeExecutable ?? "(not selected)"));
        text.AppendLine("Startup log: " + (_startupLogPath ?? Path.Combine(RepoRoot, "t3-startup.log") + " (unavailable)"));
        text.AppendLine("Server log: " + ServerLog);
        text.AppendLine("When: " + DateTimeOffset.Now.ToString("u"));
        return text.ToString().TrimEnd();
    }

    /// <summary>
    /// Every startup failure reaches the person, not just the log: this launcher has no window,
    /// so a failure used to be indistinguishable from a double-click that did nothing.
    /// </summary>
    private static void ReportFailure(string title, string summary, string details, string? logPath)
    {
        string text = BuildDiagnostics(summary, details);
        string logLine = "FAILURE: " + summary.Replace(Environment.NewLine, " ")
            + (string.IsNullOrWhiteSpace(details) ? string.Empty : Environment.NewLine + details);
        _startupLogPath = LauncherPolicy.AppendStartupLog(RepoRoot, logLine) ?? _startupLogPath;
        try
        {
            File.AppendAllText(ServerLog,
                $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] {title}: {summary}{Environment.NewLine}{text}{Environment.NewLine}");
        }
        catch
        {
            // The window still carries the information when the log is unwritable.
        }

        // --no-browser is the smoke-test switch: a modal window would hang an automated run,
        // and the log plus the exit code are the report in that mode.
        if (_noBrowser) { return; }
        try
        {
            StartupFailureWindow.Show(title, summary, text, logPath);
        }
        catch
        {
            MessageBox.Show(text, title, MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private static int Fail(string title, string summary, string details, string? logPath)
    {
        ReportFailure(title, summary, details, logPath);
        return 1;
    }

    private static void OpenBrowser()
    {
        if (_noBrowser) { return; }
        // Handing the URL to the shell can block for as long as a cold browser
        // needs to start up, and it never returns if Windows decides to ask which
        // app should handle it. The windowless `start` command owns the launch on
        // its own thread instead, so the tray never waits on a browser.
        Task.Run(() =>
        {
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = "cmd.exe",
                    Arguments = "/c start \"\" \"" + LocalUrl + "\"",
                    UseShellExecute = false,
                    CreateNoWindow = true,
                })?.Dispose();
            }
            catch
            {
                // No default browser; the URL remains visible in the tray UI.
            }
        });
    }

    private static void Notify(string text)
    {
        if (_tray == null) { return; }
        _tray.BalloonTipTitle = DisplayName;
        _tray.BalloonTipText = text;
        _tray.ShowBalloonTip(4000);
    }
}
