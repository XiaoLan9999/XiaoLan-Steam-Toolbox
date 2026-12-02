using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

internal enum SteamPublicMethod
{
    CreatePipe, ReleasePipe, ConnectUser, ReleaseUser, GetUser, GetFriends, GetUtils, GetGeneric, GetApps,
    LoggedOn, SteamId, GetAppId, SubscribedApp, SetPresence, GetPresence, CountPresence, IndexPresence,
    SendMethod, ResponseInfo, ResponseData, ReleaseMethod, SendNotification, GetScreenshots, AddScreenshot
}

internal sealed class SteamPublicProfile
{
    internal sealed class Call
    {
        internal readonly SteamPublicMethod Method;
        internal readonly int VtableRva, Slot, FunctionRva;
        internal Call(SteamPublicMethod method, int vtableRva, int slot, int functionRva)
        {
            Method = method; VtableRva = vtableRva; Slot = slot; FunctionRva = functionRva;
        }
    }

    internal readonly string Hash, FileVersion;
    private readonly Dictionary<SteamPublicMethod, Call> calls = new Dictionary<SteamPublicMethod, Call>();
    private readonly HashSet<string> capabilities;
    private readonly Dictionary<string, int> exports;
    private static SteamPublicProfile configured;
    private SteamPublicProfile(string hash, string fileVersion, Call[] entries) : this(hash, fileVersion, entries, new string[] { "presence" }, new Dictionary<string, int>()) { }
    private SteamPublicProfile(string hash, string fileVersion, Call[] entries, string[] allowed, Dictionary<string, int> exported)
    {
        Hash = hash; FileVersion = fileVersion;
        foreach (Call entry in entries) calls.Add(entry.Method, entry);
        capabilities = new HashSet<string>(allowed, StringComparer.Ordinal); exports = exported;
    }
    internal Call Get(SteamPublicMethod method) { return calls[method]; }
    internal bool Supports(string capability) { return capabilities.Contains(capability); }
    internal int Export(string name) { return exports[name]; }
    internal static bool IsSupported(string hash) { return IsSupported(hash, "presence"); }
    internal static bool IsSupported(string hash, string capability) { SteamPublicProfile profile; return TrySelect(hash, out profile) && profile.Supports(capability); }
    internal static bool TrySelect(string hash, out SteamPublicProfile profile)
    {
        if (configured != null && String.Equals(hash, configured.Hash, StringComparison.Ordinal)) { profile = configured; return true; }
        if (String.Equals(hash, Previous.Hash, StringComparison.Ordinal)) { profile = Previous; return true; }
        if (String.Equals(hash, Current.Hash, StringComparison.Ordinal)) { profile = Current; return true; }
        profile = null; return false;
    }
    // Main verifies the catalog signature. This process pins exactly those approved profile bytes,
    // then independently validates its fixed ABI/schema and every loaded vtable/function address.
    internal static string[] ConfigureArguments(string[] args, bool permitted)
    {
        configured = null;
        if (args == null) throw Invalid();
        int marker = Array.IndexOf(args, "--compat-profile");
        int digest = Array.IndexOf(args, "--compat-sha256");
        if (marker < 0 && digest < 0) return args;
        if (!permitted || marker != args.Length - 4 || digest != args.Length - 2 || marker < 0
            || Array.LastIndexOf(args, "--compat-profile") != marker || Array.LastIndexOf(args, "--compat-sha256") != digest) throw Invalid();
        configured = LoadApproved(args[marker + 1], args[digest + 1]);
        string[] trimmed = new string[marker]; Array.Copy(args, trimmed, marker); return trimmed;
    }
    private static InvalidDataException Invalid() { return new InvalidDataException("Compatibility profile rejected"); }
    private static readonly Regex HashText = new Regex("\\A[0-9a-f]{64}\\z", RegexOptions.CultureInvariant);
    private static readonly Regex VersionText = new Regex("\\A[0-9]{1,5}(?:\\.[0-9]{1,5}){3}\\z", RegexOptions.CultureInvariant);
    internal static SteamPublicProfile LoadApproved(string path, string digest)
    {
        if (IntPtr.Size != 8 || String.IsNullOrEmpty(path) || !Path.IsPathRooted(path) || path.StartsWith(@"\\", StringComparison.Ordinal)
            || path.IndexOf('\0') >= 0 || digest == null || !HashText.IsMatch(digest)) throw Invalid();
        string full = Path.GetFullPath(path);
        for (string current = full; current != null; current = Path.GetDirectoryName(current))
        {
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0) throw Invalid();
            string parent = Path.GetDirectoryName(current); if (parent == current) break;
        }
        byte[] bytes;
        using (FileStream stream = File.Open(full, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (stream.Length < 2 || stream.Length > 256 * 1024) throw Invalid();
            bytes = new byte[(int)stream.Length]; int offset = 0;
            while (offset < bytes.Length) { int count = stream.Read(bytes, offset, bytes.Length - offset); if (count == 0) throw Invalid(); offset += count; }
            if (stream.ReadByte() != -1) throw Invalid();
            using (SHA256 sha = SHA256.Create()) if (BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant() != digest) throw Invalid();
        }
        return ParseProfile(new UTF8Encoding(false, true).GetString(bytes));
    }
    private static Dictionary<string, object> Object(object value) { Dictionary<string, object> item = value as Dictionary<string, object>; if (item == null) throw Invalid(); return item; }
    private static string Text(Dictionary<string, object> item, string key) { object value; if (!item.TryGetValue(key, out value) || !(value is string)) throw Invalid(); return (string)value; }
    private static void Keys(Dictionary<string, object> item, string[] required, string optional)
    {
        HashSet<string> allowed = new HashSet<string>(required, StringComparer.Ordinal); if (optional != null) allowed.Add(optional);
        foreach (string key in item.Keys) if (!allowed.Contains(key)) throw Invalid();
        foreach (string key in required) if (!item.ContainsKey(key)) throw Invalid();
    }
    private static int Number(Dictionary<string, object> item, string key, bool zero)
    {
        object value; if (!item.TryGetValue(key, out value) || !(value is int) || (int)value < (zero ? 0 : 1) || (int)value >= 0x10000000) throw Invalid(); return (int)value;
    }
    private static int Slot(SteamPublicMethod method)
    {
        switch (method) {
            case SteamPublicMethod.CreatePipe: return 0; case SteamPublicMethod.ReleasePipe: return 1; case SteamPublicMethod.ConnectUser: return 2;
            case SteamPublicMethod.ReleaseUser: return 4; case SteamPublicMethod.GetUser: return 5; case SteamPublicMethod.GetFriends: return 8;
            case SteamPublicMethod.GetUtils: return 9; case SteamPublicMethod.GetGeneric: return 12; case SteamPublicMethod.GetApps: return 15;
            case SteamPublicMethod.LoggedOn: return 1; case SteamPublicMethod.SteamId: return 2; case SteamPublicMethod.GetAppId: return 9;
            case SteamPublicMethod.SubscribedApp: return 6; case SteamPublicMethod.SetPresence: return 41; case SteamPublicMethod.GetPresence: return 43;
            case SteamPublicMethod.CountPresence: return 44; case SteamPublicMethod.IndexPresence: return 45; case SteamPublicMethod.SendMethod: return 0;
            case SteamPublicMethod.ResponseInfo: return 1; case SteamPublicMethod.ResponseData: return 2; case SteamPublicMethod.ReleaseMethod: return 3;
            case SteamPublicMethod.SendNotification: return 4; case SteamPublicMethod.GetScreenshots: return 18; case SteamPublicMethod.AddScreenshot: return 1;
            default: throw Invalid();
        }
    }
    private static string Interface(SteamPublicMethod method)
    {
        if (method <= SteamPublicMethod.GetApps || method == SteamPublicMethod.GetScreenshots) return "client";
        if (method == SteamPublicMethod.LoggedOn || method == SteamPublicMethod.SteamId) return "user";
        if (method == SteamPublicMethod.GetAppId) return "utils";
        if (method == SteamPublicMethod.SubscribedApp) return "apps";
        if (method >= SteamPublicMethod.SetPresence && method <= SteamPublicMethod.IndexPresence) return "friends";
        return method == SteamPublicMethod.AddScreenshot ? "screenshots" : "unified";
    }
    internal static SteamPublicProfile ParseProfile(string json)
    {
        if (json == null || json.Length > 256 * 1024) throw Invalid();
        Dictionary<string, object> root = Object(new ProfileJson(json).Parse());
        Keys(root, new string[] { "sha256", "fileVersion", "architecture", "abi", "capabilities", "methods" }, "exports");
        string hash = Text(root, "sha256"), version = Text(root, "fileVersion");
        if (!HashText.IsMatch(hash) || !VersionText.IsMatch(version) || Text(root, "architecture") != "x64" || Text(root, "abi") != "steam-public-v1") throw Invalid();
        List<object> capabilities = root["capabilities"] as List<object>; if (capabilities == null || capabilities.Count < 1 || capabilities.Count > 3) throw Invalid();
        HashSet<string> caps = new HashSet<string>(StringComparer.Ordinal);
        foreach (object value in capabilities) { string cap = value as string; if ((cap != "presence" && cap != "identity" && cap != "screenshots") || !caps.Add(cap)) throw Invalid(); }
        Dictionary<string, object> methods = Object(root["methods"]); if (methods.Count > 24) throw Invalid();
        List<Call> calls = new List<Call>(); HashSet<SteamPublicMethod> present = new HashSet<SteamPublicMethod>();
        Dictionary<string, int> tables = new Dictionary<string, int>(StringComparer.Ordinal);
        foreach (KeyValuePair<string, object> method in methods) {
            SteamPublicMethod name; if (!Enum.TryParse<SteamPublicMethod>(method.Key, false, out name) || name.ToString() != method.Key) throw Invalid();
            Dictionary<string, object> row = Object(method.Value); Keys(row, new string[] { "vtableRva", "slot", "functionRva" }, null);
            int table = Number(row, "vtableRva", false), slot = Number(row, "slot", true), function = Number(row, "functionRva", false);
            if (table % 8 != 0 || slot != Slot(name) || !present.Add(name)) throw Invalid();
            string group = Interface(name); int previous; if (tables.TryGetValue(group, out previous) && previous != table) throw Invalid(); tables[group] = table;
            calls.Add(new Call(name, table, slot, function));
        }
        Dictionary<string, int> exports = new Dictionary<string, int>(StringComparer.Ordinal);
        if (root.ContainsKey("exports")) foreach (KeyValuePair<string, object> export in Object(root["exports"])) {
            if (export.Key != "Steam_BGetCallback" && export.Key != "Steam_FreeLastCallback" && export.Key != "Steam_ReleaseThreadLocalMemory") throw Invalid();
            if (!(export.Value is int) || (int)export.Value < 1 || (int)export.Value >= 0x10000000) throw Invalid(); exports.Add(export.Key, (int)export.Value);
        }
        foreach (string cap in caps) {
            SteamPublicMethod[] required = cap == "presence" ? new SteamPublicMethod[] { SteamPublicMethod.CreatePipe, SteamPublicMethod.ReleasePipe, SteamPublicMethod.ConnectUser, SteamPublicMethod.ReleaseUser, SteamPublicMethod.GetUser, SteamPublicMethod.GetFriends, SteamPublicMethod.GetUtils, SteamPublicMethod.GetGeneric, SteamPublicMethod.GetApps, SteamPublicMethod.LoggedOn, SteamPublicMethod.SteamId, SteamPublicMethod.GetAppId, SteamPublicMethod.SubscribedApp, SteamPublicMethod.SetPresence, SteamPublicMethod.GetPresence, SteamPublicMethod.CountPresence, SteamPublicMethod.IndexPresence, SteamPublicMethod.SendMethod, SteamPublicMethod.ResponseInfo, SteamPublicMethod.ResponseData, SteamPublicMethod.ReleaseMethod, SteamPublicMethod.SendNotification }
                : cap == "identity" ? new SteamPublicMethod[] { SteamPublicMethod.CreatePipe, SteamPublicMethod.ReleasePipe, SteamPublicMethod.ConnectUser, SteamPublicMethod.ReleaseUser, SteamPublicMethod.GetUser, SteamPublicMethod.LoggedOn, SteamPublicMethod.SteamId }
                : new SteamPublicMethod[] { SteamPublicMethod.CreatePipe, SteamPublicMethod.ReleasePipe, SteamPublicMethod.ConnectUser, SteamPublicMethod.ReleaseUser, SteamPublicMethod.GetUser, SteamPublicMethod.GetUtils, SteamPublicMethod.GetApps, SteamPublicMethod.GetGeneric, SteamPublicMethod.GetScreenshots, SteamPublicMethod.LoggedOn, SteamPublicMethod.SteamId, SteamPublicMethod.GetAppId, SteamPublicMethod.SubscribedApp, SteamPublicMethod.AddScreenshot };
            foreach (SteamPublicMethod method in required) if (!present.Contains(method)) throw Invalid();
            if ((cap == "identity" || cap == "screenshots") && !exports.ContainsKey("Steam_ReleaseThreadLocalMemory")) throw Invalid();
            if (cap == "screenshots" && (!exports.ContainsKey("Steam_BGetCallback") || !exports.ContainsKey("Steam_FreeLastCallback"))) throw Invalid();
        }
        string[] allowedCaps = new string[caps.Count]; caps.CopyTo(allowedCaps);
        return new SteamPublicProfile(hash, version, calls.ToArray(), allowedCaps, exports);
    }
    private sealed class ProfileJson
    {
        private readonly string text; private int offset, nodes;
        internal ProfileJson(string source) { text = source; }
        private void White() { while (offset < text.Length && (text[offset] == ' ' || text[offset] == '\r' || text[offset] == '\n' || text[offset] == '\t')) offset++; }
        private char Take() { if (offset >= text.Length) throw Invalid(); return text[offset++]; }
        private string String()
        {
            if (Take() != '"') throw Invalid(); StringBuilder result = new StringBuilder();
            while (true) {
                char value = Take(); if (value == '"') return result.ToString(); if (value < 0x20) throw Invalid();
                if (value == '\\') {
                    value = Take(); if (value == 'u') { int code; if (offset + 4 > text.Length || !Int32.TryParse(text.Substring(offset, 4), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out code)) throw Invalid(); offset += 4; value = (char)code; }
                    else if (value == 'b') value = '\b'; else if (value == 'f') value = '\f'; else if (value == 'n') value = '\n'; else if (value == 'r') value = '\r'; else if (value == 't') value = '\t'; else if (value != '"' && value != '\\' && value != '/') throw Invalid();
                }
                result.Append(value); if (result.Length > 256) throw Invalid();
            }
        }
        private object Value(int depth)
        {
            if (depth > 8 || ++nodes > 1024) throw Invalid(); White(); if (offset >= text.Length) throw Invalid(); char current = text[offset];
            if (current == '"') return String();
            if (current == '{') {
                offset++; White(); Dictionary<string, object> result = new Dictionary<string, object>(StringComparer.Ordinal); if (offset < text.Length && text[offset] == '}') { offset++; return result; }
                while (true) { White(); string key = String(); White(); if (Take() != ':' || result.ContainsKey(key)) throw Invalid(); result.Add(key, Value(depth + 1)); White(); char next = Take(); if (next == '}') return result; if (next != ',') throw Invalid(); }
            }
            if (current == '[') {
                offset++; White(); List<object> result = new List<object>(); if (offset < text.Length && text[offset] == ']') { offset++; return result; }
                while (true) { if (result.Count >= 32) throw Invalid(); result.Add(Value(depth + 1)); White(); char next = Take(); if (next == ']') return result; if (next != ',') throw Invalid(); }
            }
            int start = offset; if (current < '0' || current > '9') throw Invalid(); offset++;
            if (current != '0') while (offset < text.Length && text[offset] >= '0' && text[offset] <= '9') offset++;
            int number; if (!Int32.TryParse(text.Substring(start, offset - start), NumberStyles.None, CultureInfo.InvariantCulture, out number)) throw Invalid(); return number;
        }
        internal object Parse() { object value = Value(0); White(); if (offset != text.Length) throw Invalid(); return value; }
    }
    internal static bool Matches(IntPtr module, IntPtr actualVtable, IntPtr actualFunction, Call expected)
    {
        return module != IntPtr.Zero && actualVtable == new IntPtr(module.ToInt64() + expected.VtableRva)
            && actualFunction == new IntPtr(module.ToInt64() + expected.FunctionRva);
    }

    // Each row was checked against its exact disk image; no relocation delta or version fallback is used.
    private static readonly SteamPublicProfile Previous = new SteamPublicProfile(
        "e9045710ec7ee47d7b7488d1c5dda2d933dec7e251e965967a5c48f4df68eb4e", "11.12.30.07", new Call[] {
            new Call(SteamPublicMethod.CreatePipe, 0x130c398, 0, 0x516230),
            new Call(SteamPublicMethod.ReleasePipe, 0x130c398, 1, 0x7202a0),
            new Call(SteamPublicMethod.ConnectUser, 0x130c398, 2, 0x71ff40),
            new Call(SteamPublicMethod.ReleaseUser, 0x130c398, 4, 0x71ff90),
            new Call(SteamPublicMethod.GetUser, 0x130c398, 5, 0x71ffd0),
            new Call(SteamPublicMethod.GetFriends, 0x130c398, 8, 0x720070),
            new Call(SteamPublicMethod.GetUtils, 0x130c398, 9, 0x720090),
            new Call(SteamPublicMethod.GetGeneric, 0x130c398, 12, 0x7201a0),
            new Call(SteamPublicMethod.GetApps, 0x130c398, 15, 0x7200e0),
            new Call(SteamPublicMethod.LoggedOn, 0x13193c8, 1, 0x71e550),
            new Call(SteamPublicMethod.SteamId, 0x13193c8, 2, 0x722bc0),
            new Call(SteamPublicMethod.GetAppId, 0x131aab0, 9, 0x72e210),
            new Call(SteamPublicMethod.SubscribedApp, 0x130b018, 6, 0x71e810),
            new Call(SteamPublicMethod.SetPresence, 0x130e640, 41, 0x7233c0),
            new Call(SteamPublicMethod.GetPresence, 0x130e640, 43, 0x722f80),
            new Call(SteamPublicMethod.CountPresence, 0x130e640, 44, 0x723000),
            new Call(SteamPublicMethod.IndexPresence, 0x130e640, 45, 0x722fc0),
            new Call(SteamPublicMethod.SendMethod, 0x130aa78, 0, 0x71e540),
            new Call(SteamPublicMethod.ResponseInfo, 0x130aa78, 1, 0x71e520),
            new Call(SteamPublicMethod.ResponseData, 0x130aa78, 2, 0x71e500),
            new Call(SteamPublicMethod.ReleaseMethod, 0x130aa78, 3, 0x71e530),
            new Call(SteamPublicMethod.SendNotification, 0x130aa78, 4, 0x71e550)
        });
    private static readonly SteamPublicProfile Current = new SteamPublicProfile(
        "253e0a11a4415b38c78a42f7bdd6ecc426455f06c1ba6453a48090df3142dbbc", "11.15.70.27", new Call[] {
            new Call(SteamPublicMethod.CreatePipe, 0x130c7d8, 0, 0x5162f0),
            new Call(SteamPublicMethod.ReleasePipe, 0x130c7d8, 1, 0x720360),
            new Call(SteamPublicMethod.ConnectUser, 0x130c7d8, 2, 0x720000),
            new Call(SteamPublicMethod.ReleaseUser, 0x130c7d8, 4, 0x720050),
            new Call(SteamPublicMethod.GetUser, 0x130c7d8, 5, 0x720090),
            new Call(SteamPublicMethod.GetFriends, 0x130c7d8, 8, 0x720130),
            new Call(SteamPublicMethod.GetUtils, 0x130c7d8, 9, 0x720150),
            new Call(SteamPublicMethod.GetGeneric, 0x130c7d8, 12, 0x720260),
            new Call(SteamPublicMethod.GetApps, 0x130c7d8, 15, 0x7201a0),
            new Call(SteamPublicMethod.LoggedOn, 0x1319808, 1, 0x71e610),
            new Call(SteamPublicMethod.SteamId, 0x1319808, 2, 0x722c80),
            new Call(SteamPublicMethod.GetAppId, 0x131aef0, 9, 0x72e2d0),
            new Call(SteamPublicMethod.SubscribedApp, 0x130b458, 6, 0x71e8d0),
            new Call(SteamPublicMethod.SetPresence, 0x130ea80, 41, 0x723480),
            new Call(SteamPublicMethod.GetPresence, 0x130ea80, 43, 0x723040),
            new Call(SteamPublicMethod.CountPresence, 0x130ea80, 44, 0x7230c0),
            new Call(SteamPublicMethod.IndexPresence, 0x130ea80, 45, 0x723080),
            new Call(SteamPublicMethod.SendMethod, 0x130aeb8, 0, 0x71e600),
            new Call(SteamPublicMethod.ResponseInfo, 0x130aeb8, 1, 0x71e5e0),
            new Call(SteamPublicMethod.ResponseData, 0x130aeb8, 2, 0x71e5c0),
            new Call(SteamPublicMethod.ReleaseMethod, 0x130aeb8, 3, 0x71e5f0),
            new Call(SteamPublicMethod.SendNotification, 0x130aeb8, 4, 0x71e610),
            new Call(SteamPublicMethod.GetScreenshots, 0x130c7d8, 18, 0x7203d0),
            new Call(SteamPublicMethod.AddScreenshot, 0x1315640, 1, 0x729900)
        }, new string[] { "presence", "identity", "screenshots" }, new Dictionary<string, int>(StringComparer.Ordinal) {
            { "Steam_BGetCallback", 0x984d00 }, { "Steam_FreeLastCallback", 0x984d30 }, { "Steam_ReleaseThreadLocalMemory", 0x984db0 }
        });
}
