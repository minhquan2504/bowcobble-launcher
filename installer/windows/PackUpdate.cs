using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text;
using System.Threading;

namespace CobbleVN.Installer
{
    // Chỉ ghi đúng tệp được phép do bộ cài quản lý (RP và 3 mod nội bộ). Không giải nén ZIP vào thư mục người chơi.
    // Tương thích C# 5 (.NET Framework 4.x csc.exe).
    internal static class PackUpdate
    {
        internal const string DefaultPackVersion = "0.5.5";
        internal const string Relative = "resourcepacks/" + InstallEngine.CobbleVnResourcePackFile;
        internal const long Limit = 256L * 1024 * 1024;

        private static readonly string[] AllowedInternalJarPrefixes = new string[]
        {
            "cobblemon_ranked-",
            "cobblevn-mining-client-",
            "cobble_contests_vn_"
        };

        private static bool IsValidSha1Hex(string value)
        {
            if (string.IsNullOrEmpty(value) || value.Length != 40) return false;
            for (int i = 0; i < value.Length; i++)
            {
                char c = value[i];
                bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
                if (!ok) return false;
            }
            return true;
        }

        private static bool IsValidChecksum(string hash)
        {
            return SafePaths.IsValidSha256Hex(hash) || IsValidSha1Hex(hash);
        }

        private static bool FileMatchesHash(string filePath, string hash)
        {
            if (SafePaths.IsValidSha256Hex(hash))
                return SafePaths.ConstantTimeHexEquals(SafePaths.ComputeSha256(filePath), hash);
            if (IsValidSha1Hex(hash))
                return SafePaths.ConstantTimeHexEquals(SafePaths.ComputeSha1(filePath), hash);
            return false;
        }

        internal static bool IsAllowedManagedRelative(string relative)
        {
            if (string.IsNullOrWhiteSpace(relative)) return false;
            string clean;
            try
            {
                clean = SafePaths.NormalizeRelativePath(relative);
            }
            catch
            {
                return false;
            }
            if (string.Equals(clean, Relative, StringComparison.OrdinalIgnoreCase)) return true;
            if (clean.StartsWith("mods/", StringComparison.OrdinalIgnoreCase))
            {
                string fileName = clean.Substring("mods/".Length);
                if (fileName.IndexOf('/') >= 0 || !fileName.EndsWith(".jar", StringComparison.OrdinalIgnoreCase))
                    return false;
                for (int i = 0; i < AllowedInternalJarPrefixes.Length; i++)
                {
                    if (fileName.StartsWith(AllowedInternalJarPrefixes[i], StringComparison.OrdinalIgnoreCase))
                        return true;
                }
            }
            return false;
        }

        private static string[] Targets(string root, string game, string cleanRel, IDictionary<string, object> doc)
        {
            var profile = SafePaths.SafeCombine(game, cleanRel);
            if (JsonUtil.GetString(doc, "launcherMode", "") == "TLauncherMirror"
                && JsonUtil.GetStringList(doc, "mirroredFiles").Exists(
                    x => string.Equals(x.Replace('\\', '/'), cleanRel, StringComparison.OrdinalIgnoreCase)))
                return new[] { profile, SafePaths.SafeCombine(root, cleanRel) };
            return new[] { profile };
        }

        internal static bool Needed(string root, string version, string hash)
        {
            return NeededFile(root, version, Relative, hash);
        }

        internal static bool NeededFile(string root, string version, string relative, string hash)
        {
            if (!IsAllowedManagedRelative(relative) || !IsValidChecksum(hash)) return false;
            string cleanRel = SafePaths.NormalizeRelativePath(relative);
            var game = SafePaths.SafeCombine(root, "versions/" + version);
            var meta = Path.Combine(game, InstallEngine.ManagedFileName);
            if (!File.Exists(meta)) return false;
            var doc = JsonUtil.ParseObject(File.ReadAllText(meta, Encoding.UTF8));
            foreach (string file in Targets(root, game, cleanRel, doc))
            {
                if (!File.Exists(file) || !FileMatchesHash(file, hash)) return true;
            }
            return false;
        }

        internal static List<string> FindOutdatedManagedFiles(string root, string version, IDictionary<string, string> remoteHashes)
        {
            var outdated = new List<string>();
            if (remoteHashes == null) return outdated;
            foreach (var kv in remoteHashes)
            {
                if (NeededFile(root, version, kv.Key, kv.Value))
                    outdated.Add(SafePaths.NormalizeRelativePath(kv.Key));
            }
            return outdated;
        }

        internal static void Apply(string root, string version, Stream input, long length, string hash,
                                   CancellationToken cancel, Action<long> report)
        {
            ApplyFile(root, version, Relative, input, length, hash, cancel, report);
        }

        internal static void ApplyFile(string root, string version, string relative, Stream input, long length, string hash,
                                       CancellationToken cancel, Action<long> report)
        {
            if (!IsAllowedManagedRelative(relative) || !IsValidChecksum(hash) || length > Limit || length == 0)
                throw new InvalidDataException("Thông tin tệp cập nhật không hợp lệ.");
            string cleanRel = SafePaths.NormalizeRelativePath(relative);
            bool isResourcePack = string.Equals(cleanRel, Relative, StringComparison.OrdinalIgnoreCase);
            bool isJar = cleanRel.EndsWith(".jar", StringComparison.OrdinalIgnoreCase);

            var game = SafePaths.SafeCombine(root, "versions/" + version);
            var meta = Path.Combine(game, InstallEngine.ManagedFileName);
            var doc = JsonUtil.ParseObject(File.ReadAllText(meta, Encoding.UTF8));
            var files = doc["files"] as IDictionary<string, object>;
            if (files == null || (isResourcePack && !files.ContainsKey(Relative)))
                throw new InvalidDataException("Hồ sơ chưa quản lý gói giao diện này.");
            var targets = new List<string>(Targets(root, game, cleanRel, doc));
            targets.Add(meta);
            var id = "." + Guid.NewGuid().ToString("N");
            string staged = targets[0] + id;
            int committed = 0;
            try
            {
                long total = 0;
                Directory.CreateDirectory(Path.GetDirectoryName(staged));
                using (var output = new FileStream(staged, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    var buffer = new byte[81920];
                    int count;
                    while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        cancel.ThrowIfCancellationRequested();
                        total += count;
                        if (total > Limit) throw new InvalidDataException("Tệp cập nhật vượt 256 MB.");
                        output.Write(buffer, 0, count);
                        if (report != null) report(total);
                    }
                }
                if ((length >= 0 && length != total) || !FileMatchesHash(staged, hash))
                    throw new InvalidDataException("Tệp tải về không khớp mã kiểm tra. Hãy kiểm tra cập nhật lại.");
                using (var zip = ZipFile.OpenRead(staged))
                {
                    if (isResourcePack)
                    {
                        if (zip.GetEntry("pack.mcmeta") == null || zip.GetEntry("assets/cobblevn/font/gui_hd.json") == null)
                            throw new InvalidDataException("Gói giao diện thiếu dữ liệu.");
                    }
                    else if (isJar)
                    {
                        if (zip.GetEntry("fabric.mod.json") == null)
                            throw new InvalidDataException("Tệp mod không hợp lệ (thiếu fabric.mod.json).");
                    }
                }
                for (int i = 1; i < targets.Count - 1; ++i)
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(targets[i]));
                    File.Copy(staged, targets[i] + id);
                }
                string actualSha1 = SafePaths.ComputeSha1(staged);
                string actualSha256 = SafePaths.ComputeSha256(staged);
                files[cleanRel] = new Dictionary<string, object> {
                    {"sha1", actualSha1}, {"sha256", actualSha256}, {"size", total}, {"source", "launcher"}
                };
                if (!doc.ContainsKey("packVersion"))
                {
                    doc["packVersion"] = DefaultPackVersion;
                }
                File.WriteAllText(meta + id, JsonUtil.SerializePretty(doc), new UTF8Encoding(false));
                cancel.ThrowIfCancellationRequested();
                // Tất cả tệp đã sẵn sàng. Không ngắt giữa các bước thay thế và ghi metadata.
                foreach (var dest in targets)
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    if (File.Exists(dest)) File.Replace(dest + id, dest, dest + id + ".bak");
                    else File.Move(dest + id, dest);
                    ++committed;
                }
            }
            catch
            {
                for (int i = committed - 1; i >= 0; --i)
                {
                    var dest = targets[i];
                    var backup = dest + id + ".bak";
                    if (File.Exists(backup)) File.Replace(backup, dest, null);
                    else File.Delete(dest);
                }
                throw;
            }
            finally
            {
                foreach (var dest in targets)
                {
                    try { File.Delete(dest + id); } catch (IOException) { }
                    if (committed == targets.Count)
                        try { File.Delete(dest + id + ".bak"); } catch (IOException) { }
                }
            }
        }
    }
}
