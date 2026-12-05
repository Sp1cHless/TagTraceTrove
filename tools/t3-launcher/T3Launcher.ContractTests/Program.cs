using System.Diagnostics;
using System.Net;
using T3Launcher;

if (args.Contains("--bootstrap-recovery")) { BootstrapRecoveryCheck.Run(); return; }
if (args.Contains("--installation-progress")) { InstallationProgressCheck.Run(); return; }
if (args.Length == 3 && args[0] == "--cloud-paths") { CloudPathCheck.Run(args[1], args[2]); return; }

static void Assert(bool condition, string message)
{
    if (!condition) throw new InvalidOperationException(message);
}

var defaults = LauncherPolicy.ParseOptions(Array.Empty<string>());
Assert(!defaults.LanEnabled && !defaults.NoBrowser, "default launch must remain localhost with browser enabled");

var lan = LauncherPolicy.ParseOptions(["--lan", "--no-browser"]);
Assert(lan.LanEnabled && lan.NoBrowser, "explicit launcher flags were not parsed");

var localStart = new ProcessStartInfo();
LauncherPolicy.ApplyServerEnvironment(localStart, lanEnabled: false);
Assert(localStart.Environment["T3_HOST"] == "127.0.0.1", "local mode must bind loopback");
Assert(localStart.Environment["T3_ENABLE_LAN"] == "false", "local mode must explicitly disable LAN permission");

var lanStart = new ProcessStartInfo();
LauncherPolicy.ApplyServerEnvironment(lanStart, lanEnabled: true);
Assert(lanStart.Environment["T3_HOST"] == "0.0.0.0", "LAN mode must bind all interfaces");
Assert(lanStart.Environment["T3_ENABLE_LAN"] == "true", "LAN mode must explicitly grant LAN permission");
Assert(lanStart.Environment["T3_OPEN_BROWSER"] == "0", "server must not open a second browser");

var pairedLocal = new ProcessStartInfo();
LauncherPolicy.ApplyServerEnvironment(pairedLocal, lanEnabled: false);
var privateAddresses = LauncherPolicy.FindPrivateIpv4Addresses();
if (privateAddresses.Count > 0)
{
    Assert(
        pairedLocal.Environment["T3_PAIRED_HOST"] == privateAddresses[0].ToString(),
        "a plain launch must advertise a private address so encrypted pairing starts");
}
else
{
    Assert(
        string.IsNullOrWhiteSpace(pairedLocal.Environment["T3_PAIRED_HOST"]),
        "without a private address the launcher must not invent a pairing host");
}

var pinned = new ProcessStartInfo();
pinned.Environment["T3_PAIRED_HOST"] = "10.9.9.9";
LauncherPolicy.ApplyServerEnvironment(pinned, lanEnabled: true);
Assert(
    pinned.Environment["T3_PAIRED_HOST"] == "10.9.9.9",
    "an explicitly configured pairing host must win over the detected address");

// Phone access is a setting, and it defaults on: with the file absent the plain launch above
// already proved the advertisement, and a stored "off" must stop it.
string settingsDir = Path.Combine(Path.GetTempPath(), "t3-launcher-contracts-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(settingsDir);
string settingsPath = LauncherPolicy.SystemSettingsPath(settingsDir, dataDir: null);
Assert(Path.GetFileName(settingsPath) == "t3-settings.json", "settings file name changed");
Assert(Path.GetFileName(Path.GetDirectoryName(settingsPath)!) == ".data", "settings must live in the server's data directory");
Directory.CreateDirectory(Path.GetDirectoryName(settingsPath)!);
Assert(LauncherPolicy.AutoAllowMobileConnection(settingsPath), "a missing settings file must default to phone access on");

File.WriteAllText(settingsPath, "{\"autoAllowMobileConnection\":false}");
Assert(!LauncherPolicy.AutoAllowMobileConnection(settingsPath), "a stored off must disable phone access");
var disabled = new ProcessStartInfo();
LauncherPolicy.ApplyServerEnvironment(disabled, lanEnabled: false, autoAllowMobileConnection: false);
// A missing key throws on the indexer, so the check has to be a lookup.
Assert(
    !disabled.Environment.TryGetValue("T3_PAIRED_HOST", out string? advertised) || string.IsNullOrWhiteSpace(advertised),
    "phone access off must not advertise a pairing host");
Assert(disabled.Environment["T3_HOST"] == "127.0.0.1", "phone access off must keep the desktop on loopback");

File.WriteAllText(settingsPath, "{\"autoAllowMobileConnection\":true}");
Assert(LauncherPolicy.AutoAllowMobileConnection(settingsPath), "a stored on must enable phone access");
File.WriteAllText(settingsPath, "{ not json");
Assert(LauncherPolicy.AutoAllowMobileConnection(settingsPath), "an unreadable settings file must fall back to phone access on");
Directory.Delete(settingsDir, recursive: true);

string fakeRoot = Path.Combine("C:\\", "repo");
string fakeLocalAppData = Path.Combine("C:\\", "Users", "test", "AppData", "Local");
var nodeCandidates = LauncherPolicy.NodeCandidates(
    fakeRoot,
    fakeLocalAppData,
    string.Join(Path.PathSeparator, Path.Combine("C:\\", "Program Files", "nodejs")));
Assert(
    nodeCandidates.Take(3).SequenceEqual([
        Path.Combine(fakeRoot, "tools", "node", "node.exe"),
        Path.Combine(fakeLocalAppData, "hermes", "node", "node.exe"),
        Path.Combine("C:\\", "Program Files", "nodejs", "node.exe"),
    ]),
    "launcher must prefer project/Hermes Node before the system PATH runtime");

var nodeStart = new ProcessStartInfo();
nodeStart.Environment["PATH"] = Path.Combine("C:\\", "Program Files", "nodejs");
LauncherPolicy.PrependExecutableDirectory(
    nodeStart,
    Path.Combine(fakeLocalAppData, "hermes", "node", "node.exe"));
Assert(
    nodeStart.Environment["PATH"]!.StartsWith(
        Path.Combine(fakeLocalAppData, "hermes", "node") + Path.PathSeparator,
        StringComparison.OrdinalIgnoreCase),
    "selected compatible Node must take precedence for tsx.cmd and npm.cmd");

var addresses = LauncherPolicy.MobileUrls(
    [IPAddress.Parse("192.168.1.20"), IPAddress.Parse("8.8.8.8"), IPAddress.Parse("10.0.0.4"), IPAddress.Parse("192.168.1.20")],
    8765);
Assert(addresses.SequenceEqual(["http://10.0.0.4:8765", "http://192.168.1.20:8765"]), "mobile URLs must contain distinct private IPv4 addresses only");

using var child = Process.Start(new ProcessStartInfo
{
    FileName = "cmd.exe",
    Arguments = "/c ping -t 127.0.0.1 >nul",
    UseShellExecute = false,
    CreateNoWindow = true,
}) ?? throw new InvalidOperationException("failed to start lifecycle fixture");
Thread.Sleep(150);
LauncherPolicy.StopProcessTree(child);
Assert(child.HasExited, "launcher Exit must terminate the owned server process tree");

string netstat = string.Join(Environment.NewLine, [
    "Active Connections",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1234",
    "  TCP    127.0.0.1:8765         0.0.0.0:0              LISTENING       12160",
    "  TCP    127.0.0.1:8765         127.0.0.1:53474        ESTABLISHED     9001",
    "  TCP    127.0.0.1:18765        0.0.0.0:0              LISTENING       7777",
    "  UDP    0.0.0.0:8765           *:*                                    555",
]);
Assert(LauncherPolicy.ListeningProcessId(netstat, 8765) == 12160, "the port owner must be read from the LISTENING row");
Assert(LauncherPolicy.ListeningProcessId(netstat, 135) == 1234, "another listening port must resolve to its own owner");
Assert(LauncherPolicy.ListeningProcessId(netstat, 8766) is null, "an unused port must have no owner");
Assert(
    LauncherPolicy.ListeningProcessId("  TCP    [::1]:8765             [::]:0                 LISTENING       4242", 8765) == 4242,
    "an IPv6 listener must also be recognized");
Assert(LauncherPolicy.Tail("a\r\nb\r\nc\r\n", 2) == "b" + Environment.NewLine + "c", "tail must keep the last lines");
Assert(LauncherPolicy.Tail("only", 5) == "only", "short logs must survive intact");
Assert(LauncherPolicy.Tail(string.Empty, 3).Length == 0, "an empty log must stay empty");

Console.WriteLine("T3 launcher LAN contracts passed");
