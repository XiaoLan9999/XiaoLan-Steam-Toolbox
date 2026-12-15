using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

// One operation per invocation. No PID, executable, registry key or command
// supplied by the renderer can select the target of a termination.
internal static class SteamSwitchHost
{
    private const string Client = "steam.exe";
    private const string Helper = "steamwebhelper.exe";
    private const int Changed = 2, Unconfirmed = 3;
    private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    private static bool Same(string a, string b) { return String.Equals(a, b, StringComparison.OrdinalIgnoreCase); }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Entry
    {
        internal uint Size, Usage, Pid;
        internal UIntPtr Heap;
        internal uint Module, Threads, Parent;
        internal int Priority;
        internal uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string Image;
    }
    [DllImport("kernel32.dll")] private static extern SafeFileHandle CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool Process32FirstW(SafeFileHandle snapshot, ref Entry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool Process32NextW(SafeFileHandle snapshot, ref Entry entry);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool ProcessIdToSessionId(uint pid, out uint session);
    [DllImport("kernel32.dll")] private static extern SafeFileHandle OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool QueryFullProcessImageNameW(SafeFileHandle process, uint flags, StringBuilder image, ref int size);
    [DllImport("kernel32.dll")] private static extern bool GetProcessTimes(SafeFileHandle process, out long created, out long exited, out long kernel, out long user);
    [DllImport("advapi32.dll")] private static extern bool OpenProcessToken(SafeFileHandle process, uint access, out IntPtr token);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] private static extern bool TerminateProcess(SafeFileHandle process, uint exitCode);
    [DllImport("kernel32.dll")] private static extern uint WaitForSingleObject(SafeFileHandle process, uint timeout);

    private static IEnumerable<Entry> Instances(SafeFileHandle snapshot, bool includeClient, bool includeHelpers)
    {
        if (snapshot.IsInvalid) throw new IOException();
        uint session = (uint)Process.GetCurrentProcess().SessionId;
        Entry row = new Entry { Size = (uint)Marshal.SizeOf(typeof(Entry)) };
        if (!Process32FirstW(snapshot, ref row)) throw new IOException();
        do
        {
            if (!(includeClient && Same(row.Image, Client)) && !(includeHelpers && Same(row.Image, Helper))) continue;
            uint ownerSession;
            if (!ProcessIdToSessionId(row.Pid, out ownerSession))
            {
                // A helper may exit with its parent before the snapshot is revisited.
                if (Marshal.GetLastWin32Error() == 87) continue; // ERROR_INVALID_PARAMETER
                throw new IOException();
            }
            if (session == ownerSession) yield return row;
        } while (Process32NextW(snapshot, ref row));
        if (Marshal.GetLastWin32Error() != 18) throw new IOException(); // ERROR_NO_MORE_FILES
    }

    // Validate the same handle that will be terminated and waited on. A PID
    // recycled since the snapshot, or a child older than its parent, cannot qualify.
    private static bool Matches(SafeFileHandle handle, string[] allowed, long earliest, long latest, out long birth)
    {
        long exit, kernel, user;
        birth = 0;
        if (handle.IsInvalid || !GetProcessTimes(handle, out birth, out exit, out kernel, out user) ||
            birth < earliest || birth > latest || exit != 0) return false;
        StringBuilder path = new StringBuilder(32768);
        int length = path.Capacity;
        if (!QueryFullProcessImageNameW(handle, 0, path, ref length)) return false;
        string image = path.ToString();
        if (!Array.Exists(allowed, value => Same(value, image))) return false;
        IntPtr token;
        if (!OpenProcessToken(handle, 8, out token)) return false; // TOKEN_QUERY
        try
        {
            using (WindowsIdentity self = WindowsIdentity.GetCurrent())
            using (WindowsIdentity owner = new WindowsIdentity(token))
                return self.User != null && self.User.Equals(owner.User);
        }
        finally { CloseHandle(token); }
    }
    private const uint StopRights = 0x100000 | 0x1000 | 1; // SYNCHRONIZE, QUERY_LIMITED_INFORMATION, TERMINATE
    private static bool End(SafeFileHandle handle, Stopwatch clock)
    {
        if (!TerminateProcess(handle, 1) && WaitForSingleObject(handle, 0) != 0) return false;
        return WaitForSingleObject(handle, (uint)Math.Max(0L, 5000L - clock.ElapsedMilliseconds)) == 0;
    }
    private static int Stop(string exe, string expectedRoot)
    {
        string root = Path.GetDirectoryName(exe);
        if (expectedRoot != null && !Same(root, Path.GetFullPath(expectedRoot))) return Changed;
        long snapshotTime = DateTime.UtcNow.ToFileTimeUtc();
        using (SafeFileHandle snapshot = CreateToolhelp32Snapshot(2, 0)) // TH32CS_SNAPPROCESS
        {
            uint pid = 0;
            foreach (Entry row in Instances(snapshot, true, false))
            {
                if (pid != 0) return Changed;
                pid = row.Pid;
            }
            if (pid != 0)
            {
                using (SafeFileHandle main = OpenProcess(StopRights, false, pid))
                {
                    long birth;
                    if (!Matches(main, new[] { exe }, 0, snapshotTime, out birth)) return Changed;
                    Stopwatch clock = Stopwatch.StartNew();
                    if (!End(main, clock)) return Unconfirmed;
                    try
                    {
                        // Rewind the original snapshot only after stopping Steam.
                        // Never traverse arbitrary child processes or another installation.
                        string cef = Path.Combine(root, "bin", "cef");
                        string[] allowed = { Path.Combine(cef, "cef.win64", Helper), Path.Combine(cef, "cef.win7", Helper) };
                        Dictionary<uint, long> owned = new Dictionary<uint, long> { { pid, birth } };
                        List<Entry> helpers = new List<Entry>(Instances(snapshot, false, true));
                        for (int depth = 0; depth < 32; depth++)
                        {
                            int previous = owned.Count;
                            foreach (Entry row in helpers)
                            {
                                long parentBirth, childBirth;
                                if (!owned.TryGetValue(row.Parent, out parentBirth) || owned.ContainsKey(row.Pid)) continue;
                                using (SafeFileHandle child = OpenProcess(StopRights, false, row.Pid))
                                {
                                    if (!Matches(child, allowed, parentBirth, snapshotTime, out childBirth)) continue;
                                    if (!End(child, clock)) return Unconfirmed;
                                    owned.Add(row.Pid, childBirth);
                                }
                            }
                            if (owned.Count == previous) break;
                        }
                    }
                    catch { return Unconfirmed; }
                }
            }
            Console.WriteLine("{\"root\":" + Quote(root) + ",\"stopped\":" + (pid == 0 ? "false" : "true") + "}");
            return 0;
        }
    }

    private static string Quote(string value)
    {
        if (value == null) return "null";
        StringBuilder json = new StringBuilder("\"");
        foreach (char c in value)
        {
            if (c < 32) json.Append("\\u").Append(((int)c).ToString("x4"));
            else { if (c == '"' || c == '\\') json.Append('\\'); json.Append(c); }
        }
        return json.Append('"').ToString();
    }
    private static string Selector(string value)
    {
        if (value != null && (value.Length > 256 || value.IndexOfAny(new[] { '\0', '\n', '\r' }) >= 0)) throw new InvalidDataException();
        return value;
    }
    private static string ReadValue(RegistryKey key, string name)
    {
        object value = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
        if (value != null && key.GetValueKind(name) != RegistryValueKind.String) throw new InvalidDataException();
        return (string)value;
    }
    private static string Installation(RegistryKey key)
    {
        string raw = ReadValue(key, "SteamExe");
        if (String.IsNullOrEmpty(raw) || raw.Length < 4 || raw[1] != ':' || (raw[2] != '\\' && raw[2] != '/') ||
            raw.IndexOf(':', 2) >= 0 || !Same(Path.GetFileName(raw), Client)) throw new InvalidDataException();
        string exe = Path.GetFullPath(raw);
        if (new DriveInfo(Path.GetPathRoot(exe)).DriveType == DriveType.Network || !File.Exists(exe)) throw new InvalidDataException();
        return exe;
    }
    private static int Main(string[] args)
    {
        try
        {
            Console.OutputEncoding = Utf8;
            if (args.Length != 1 && !(args.Length == 2 && args[0] == "stop")) return 1;
            string action = args[0];
            if (action == "running")
            {
                using (SafeFileHandle snapshot = CreateToolhelp32Snapshot(2, 0))
                {
                    foreach (Entry entry in Instances(snapshot, true, true)) { Console.WriteLine("{\"running\":true}"); return 0; }
                    Console.WriteLine("{\"running\":false}");
                    return 0;
                }
            }
            using (RegistryKey key = Registry.CurrentUser.OpenSubKey(@"Software\Valve\Steam", action == "write"))
            {
                if (key == null) return 1;
                switch (action)
                {
                    case "stop": return Stop(Installation(key), args.Length == 2 ? args[1] : null);
                    case "path": Console.WriteLine("{\"value\":" + Quote(Installation(key)) + "}"); break;
                    case "read": Console.WriteLine("{\"value\":" + Quote(Selector(ReadValue(key, "AutoLoginUser"))) + "}"); break;
                    case "write":
                        string line = Console.ReadLine();
                        if (line == null || line.Length > 1024) return 1;
                        Selector(ReadValue(key, "AutoLoginUser"));
                        if (line == "-") key.DeleteValue("AutoLoginUser", false);
                        else key.SetValue("AutoLoginUser", Selector(Utf8.GetString(Convert.FromBase64String(line))), RegistryValueKind.String);
                        Console.WriteLine("{}");
                        break;
                    default: return 1;
                }
            }
            return 0;
        }
        catch { return 1; } // Never emit raw registry values, paths or errors on failure.
    }
}
