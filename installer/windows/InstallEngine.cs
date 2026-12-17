using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

namespace CobbleVN.Installer
{
    internal enum InstallPreset
    {
        Full,
        Smooth,
        Lite
    }

    internal enum LauncherMode
    {
        AutoIsolated,
        TLauncherMirror
    }

    internal sealed class InstallOptions
    {
        public string MinecraftDir { get; set; }
        public int RamGb { get; set; }
        public InstallPreset Preset { get; set; }
        public LauncherMode LauncherMode { get; set; }
        public string ServerIp { get; set; }
        public bool InstallHdResourcePacks { get; set; }
        public bool InstallShaders { get; set; }
        public bool AddServer { get; set; }
        public bool InstallDatapacks { get; set; }
        public bool OfflineOnly { get; set; }
    }

    internal sealed class InstallProgress
    {
        public int Percent { get; set; }
        public int CompletedFiles { get; set; }
        public int TotalFiles { get; set; }
        public double SpeedMbps { get; set; }
        public string StatusText { get; set; }
    }

    internal sealed class InstallResult
    {
        public bool Success { get; set; }
        public string VersionId { get; set; }
        public string GameDir { get; set; }
        public int SkippedUpToDate { get; set; }
        public int ExtractedOffline { get; set; }
        public int DownloadedOnline { get; set; }
        public int SkippedOfflineOnly { get; set; }
        public int ObsoleteRemoved { get; set; }
        public int OverridesExtracted { get; set; }
        public int ExtrasExtracted { get; set; }
        public int DatapacksExtracted { get; set; }
        public string MirrorBackupDir { get; set; }
        public string ErrorMessage { get; set; }
    }

    internal sealed class VerifyResult
    {
        public bool PayloadValid { get; set; }
        public bool VersionJsonOk { get; set; }
        public bool TLauncherJsonOk { get; set; }
        public bool ResourcePackOk { get; set; }
        public int ValidCount { get; set; }
        public int MissingCount { get; set; }
        public int CorruptedCount { get; set; }
        public List<string> Issues { get; set; }
    }

    internal sealed class MrpackFileEntry
    {
        public string Path;
        public string Sha1;
        public string Sha512;
        public long FileSize;
        public List<string> Downloads = new List<string>();
    }

    internal static class InstallEngine
    {
        public const string ProfileKey = "cobblevn_vinhha";
        public const string ManagedFileName = ".cobblevn-managed.json";
        public const string DefaultVersionId = "CobbleVN-1.21.1";
        public const string CobbleVnResourcePackFile = "CobbleVN-resourcepack.zip";
        private const int MaxDownloadWorkers = 6;
        private const int MaxRetries = 3;

        public static void EnsureTls12()
        {
            try
            {
                ServicePointManager.SecurityProtocol = ServicePointManager.SecurityProtocol | SecurityProtocolType.Tls12;
                if (ServicePointManager.DefaultConnectionLimit < 12)
                {
                    ServicePointManager.DefaultConnectionLimit = 12;
                }
            }
            catch { }
        }

        public static InstallResult InstallOrUpdate(
            string exePath,
            InstallOptions options,
            Action<InstallProgress> reportProgress,
            Action<string> log,
            CancellationToken ct)
        {
            EnsureTls12();
            var result = new InstallResult();
            string mcDir = Path.GetFullPath(options.MinecraftDir);
            int ramGb = Math.Max(2, Math.Min(32, options.RamGb));
            string ts = DateTime.Now.ToString("yyyyMMdd-HHmmss");

            EmitProgress(reportProgress, 1, 0, 0, 0, "Đang kiểm tra toàn vẹn gói cài đặt (CVNPACK1 SHA-256)...");
            LogLine(log, "Mở và kiểm tra chữ ký SHA-256 của gói cài đặt...");

            using (var payload = PayloadReader.OpenAndVerify(exePath, true))
            {
                ct.ThrowIfCancellationRequested();
                PayloadManifest manifest = payload.Manifest;
                string versionId = string.IsNullOrWhiteSpace(manifest.VersionId) ? DefaultVersionId : manifest.VersionId;
                string serverName = string.IsNullOrWhiteSpace(manifest.ServerName) ? "BowCobble VN" : manifest.ServerName;
                string serverIp = SafePaths.SanitizeServerIp(options.ServerIp, manifest.ServerIp ?? "play.bowcobble.io.vn:25568");

                result.VersionId = versionId;
                string gameDir = SafePaths.SafeCombine(mcDir, "versions/" + versionId);
                result.GameDir = gameDir;

                LogLine(log, "Payload hợp lệ · Phiên bản " + manifest.Version + " (" + manifest.Mode + ") · SHA-256: " + payload.PayloadSha256.Substring(0, 16) + "...");
                LogLine(log, "Thư mục game riêng: " + gameDir);

                Directory.CreateDirectory(mcDir);
                Directory.CreateDirectory(gameDir);
                Directory.CreateDirectory(Path.Combine(gameDir, "mods"));
                Directory.CreateDirectory(Path.Combine(gameDir, "resourcepacks"));
                Directory.CreateDirectory(Path.Combine(gameDir, "shaderpacks"));
                Directory.CreateDirectory(Path.Combine(gameDir, "config"));

                // Load previous managed manifest for safe incremental cleanup & mirror backup preservation
                string managedJsonPath = Path.Combine(gameDir, ManagedFileName);
                var prevManaged = LoadManagedFiles(managedJsonPath);
                string prevMirrorBackupDir;
                List<string> prevMirroredFiles;
                LoadPreviousMirrorState(managedJsonPath, out prevMirrorBackupDir, out prevMirroredFiles);
                var newManaged = new Dictionary<string, Dictionary<string, object>>(StringComparer.OrdinalIgnoreCase);

                // Extract version JSON + TLauncherAdditional.json
                EmitProgress(reportProgress, 5, 0, 0, 0, "Đang tạo hồ sơ phiên bản " + versionId + "...");
                ZipArchiveEntry verEntry = payload.Archive.GetEntry("version/" + versionId + ".json") ??
                                           payload.Archive.GetEntry("version/CobbleVN-1.21.1.json");
                if (verEntry == null)
                {
                    throw new InvalidDataException("Thiếu file version JSON bên trong payload.");
                }
                string verDest = SafePaths.SafeCombine(gameDir, versionId + ".json");
                PayloadReader.ExtractEntryAtomic(verEntry, verDest);
                LogLine(log, "Đã ghi " + versionId + ".json (Fabric " + manifest.FabricLoader + " kế thừa " + manifest.McVersion + ").");

                ZipArchiveEntry tlAddEntry = payload.Archive.GetEntry("version/TLauncherAdditional.json");
                string tlAddDest = SafePaths.SafeCombine(gameDir, "TLauncherAdditional.json");
                if (tlAddEntry != null)
                {
                    PayloadReader.ExtractEntryAtomic(tlAddEntry, tlAddDest);
                }
                else
                {
                    SafePaths.WriteUtf8NoBomAtomic(tlAddDest,
                        "{\"activateSkinCapeForUserVersion\":false,\"skipHashsumValidation\":false,\"tlauncherVersion\":0,\"source\":\"local_version_repo\",\"jar\":\"1.21.1\",\"skinVersion\":false}\n");
                }
                LogLine(log, "Đã ghi TLauncherAdditional.json.");

                // Read embedded .mrpack via temporary file to stay streaming / low-RAM
                ZipArchiveEntry mrpackZipEntry = payload.Archive.GetEntry(manifest.MrpackEntry);
                if (mrpackZipEntry == null)
                {
                    throw new InvalidDataException("Thiếu modpack " + manifest.MrpackEntry + " trong payload.");
                }

                string tempMrpack = Path.Combine(Path.GetTempPath(), "cobblevn-mrpack-" + Guid.NewGuid().ToString("N") + ".mrpack");
                var desiredEntries = new List<MrpackFileEntry>();
                var hdPackNames = new List<string>();
                string detectedShaderName = manifest.ShaderPack;

                try
                {
                    PayloadReader.ExtractEntryAtomic(mrpackZipEntry, tempMrpack);
                    using (ZipArchive mrpack = ZipFile.OpenRead(tempMrpack))
                    {
                        ZipArchiveEntry idxEntry = mrpack.GetEntry("modrinth.index.json");
                        if (idxEntry == null)
                        {
                            throw new InvalidDataException("File .mrpack thiếu modrinth.index.json.");
                        }
                        string idxText;
                        using (var es = idxEntry.Open())
                        using (var sr = new StreamReader(es, Encoding.UTF8))
                        {
                            idxText = sr.ReadToEnd();
                        }

                        var allFiles = ParseMrpackFiles(idxText);
                        for (int i = 0; i < allFiles.Count; i++)
                        {
                            MrpackFileEntry f = allFiles[i];
                            string norm = SafePaths.NormalizeRelativePath(f.Path);
                            f.Path = norm;

                            if (norm.StartsWith("mods/", StringComparison.OrdinalIgnoreCase))
                            {
                                // Always install all mods from client .mrpack (Modrinth env labels can be inaccurate)
                                desiredEntries.Add(f);
                            }
                            else if (norm.StartsWith("resourcepacks/", StringComparison.OrdinalIgnoreCase))
                            {
                                string rpFile = Path.GetFileName(norm);
                                if (options.InstallHdResourcePacks && options.Preset != InstallPreset.Lite)
                                {
                                    desiredEntries.Add(f);
                                    hdPackNames.Add(rpFile);
                                }
                            }
                            else if (norm.StartsWith("shaderpacks/", StringComparison.OrdinalIgnoreCase))
                            {
                                string shFile = Path.GetFileName(norm);
                                if (string.IsNullOrEmpty(detectedShaderName)) detectedShaderName = shFile;
                                if (options.InstallShaders && options.Preset != InstallPreset.Lite)
                                {
                                    desiredEntries.Add(f);
                                }
                            }
                            else
                            {
                                desiredEntries.Add(f);
                            }
                        }

                        // Extract overrides/ and client-overrides/ from .mrpack with strict Zip-Slip checks
                        foreach (ZipArchiveEntry ov in mrpack.Entries)
                        {
                            ct.ThrowIfCancellationRequested();
                            string full = ov.FullName.Replace('\\', '/');
                            if (full.EndsWith("/", StringComparison.Ordinal)) continue;

                            string rel = null;
                            if (full.StartsWith("overrides/", StringComparison.OrdinalIgnoreCase))
                            {
                                rel = full.Substring("overrides/".Length);
                            }
                            else if (full.StartsWith("client-overrides/", StringComparison.OrdinalIgnoreCase))
                            {
                                rel = full.Substring("client-overrides/".Length);
                            }
                            if (string.IsNullOrEmpty(rel)) continue;

                            string cleanRel = SafePaths.NormalizeRelativePath(rel);
                            string dest = SafePaths.SafeCombine(gameDir, cleanRel);
                            PayloadReader.ExtractEntryAtomic(ov, dest);
                            result.OverridesExtracted++;
                            RecordManaged(newManaged, cleanRel, SafePaths.ComputeSha1(dest), new FileInfo(dest).Length, "override");
                        }
                        LogLine(log, "Đã giải nén " + result.OverridesExtracted + " file cấu hình overrides từ .mrpack.");
                    }
                }
                finally
                {
                    if (File.Exists(tempMrpack))
                    {
                        try { File.Delete(tempMrpack); } catch { }
                    }
                }

                // Collect extras & optional datapacks
                var extraEntries = new List<ZipArchiveEntry>();
                var datapackEntries = new List<ZipArchiveEntry>();
                foreach (ZipArchiveEntry e in payload.Archive.Entries)
                {
                    string n = e.FullName.Replace('\\', '/');
                    if (n.EndsWith("/", StringComparison.Ordinal)) continue;
                    if (n.StartsWith("extras/", StringComparison.OrdinalIgnoreCase))
                    {
                        extraEntries.Add(e);
                    }
                    else if (options.InstallDatapacks && n.StartsWith("datapacks/", StringComparison.OrdinalIgnoreCase))
                    {
                        datapackEntries.Add(e);
                    }
                }

                int totalSteps = desiredEntries.Count + 1 + extraEntries.Count + datapackEntries.Count;
                int completedSteps = 0;

                // Step A: Sequential check + offline extraction (ZipArchive is not thread-safe)
                var toDownload = new List<MrpackFileEntry>();
                for (int i = 0; i < desiredEntries.Count; i++)
                {
                    ct.ThrowIfCancellationRequested();
                    MrpackFileEntry f = desiredEntries[i];
                    string dest = SafePaths.SafeCombine(gameDir, f.Path);

                    if (File.Exists(dest) && !string.IsNullOrEmpty(f.Sha1))
                    {
                        string existingSha1 = SafePaths.ComputeSha1(dest);
                        if (SafePaths.ConstantTimeHexEquals(existingSha1, f.Sha1))
                        {
                            result.SkippedUpToDate++;
                            completedSteps++;
                            RecordManaged(newManaged, f.Path, existingSha1, new FileInfo(dest).Length, "existing");
                            EmitProgress(reportProgress, CalcPercent(completedSteps, totalSteps), completedSteps, totalSteps, 0,
                                "Đã có sẵn: " + Path.GetFileName(f.Path));
                            continue;
                        }
                    }

                    ZipArchiveEntry bundled = payload.Archive.GetEntry("bundle/" + f.Path);
                    if (bundled != null)
                    {
                        string part = dest + ".part-" + Guid.NewGuid().ToString("N").Substring(0, 8);
                        try
                        {
                            PayloadReader.ExtractEntryAtomic(bundled, part);
                            VerifyHashes(part, f.Sha1, f.Sha512, f.Path);
                            SafePaths.AtomicMove(part, dest);
                        }
                        finally
                        {
                            if (File.Exists(part))
                            {
                                try { File.Delete(part); } catch { }
                            }
                        }
                        result.ExtractedOffline++;
                        completedSteps++;
                        RecordManaged(newManaged, f.Path, f.Sha1, new FileInfo(dest).Length, "bundle");
                        EmitProgress(reportProgress, CalcPercent(completedSteps, totalSteps), completedSteps, totalSteps, 0,
                            "Giải nén offline: " + Path.GetFileName(f.Path));
                        continue;
                    }

                    if (options.OfflineOnly)
                    {
                        result.SkippedOfflineOnly++;
                        completedSteps++;
                        EmitProgress(reportProgress, CalcPercent(completedSteps, totalSteps), completedSteps, totalSteps, 0,
                            "Bỏ qua tải mạng (offline-only): " + Path.GetFileName(f.Path));
                    }
                    else
                    {
                        toDownload.Add(f);
                    }
                }

                // Extract custom CobbleVN-resourcepack.zip
                ct.ThrowIfCancellationRequested();
                ZipArchiveEntry rpEntry = payload.Archive.GetEntry("resourcepacks/" + CobbleVnResourcePackFile);
                if (rpEntry == null)
                {
                    throw new InvalidDataException("Thiếu resourcepacks/" + CobbleVnResourcePackFile + " trong payload.");
                }
                string rpRel = "resourcepacks/" + CobbleVnResourcePackFile;
                string rpDest = SafePaths.SafeCombine(gameDir, rpRel);
                string rpSha1 = string.Empty;
                bool rpSkip = false;
                if (File.Exists(rpDest) && !string.IsNullOrEmpty(manifest.CobbleVnResourcePackSha1))
                {
                    string existingRpSha1 = SafePaths.ComputeSha1(rpDest);
                    if (SafePaths.ConstantTimeHexEquals(existingRpSha1, manifest.CobbleVnResourcePackSha1))
                    {
                        rpSha1 = existingRpSha1;
                        rpSkip = true;
                        result.SkippedUpToDate++;
                        LogLine(log, "CobbleVN-resourcepack.zip đã mới nhất (khớp SHA-1).");
                    }
                }
                if (!rpSkip)
                {
                    EmitProgress(reportProgress, CalcPercent(completedSteps, totalSteps), completedSteps, totalSteps, 0,
                        "Đang giải nén CobbleVN-resourcepack.zip...");
                    PayloadReader.ExtractEntryAtomic(rpEntry, rpDest);
                    rpSha1 = SafePaths.ComputeSha1(rpDest);
                    if (!string.IsNullOrEmpty(manifest.CobbleVnResourcePackSha1) &&
                        !SafePaths.ConstantTimeHexEquals(rpSha1, manifest.CobbleVnResourcePackSha1))
                    {
                        throw new InvalidDataException("SHA-1 của CobbleVN-resourcepack.zip không khớp manifest.");
                    }
                    result.ExtractedOffline++;
                    LogLine(log, "Đã giải nén CobbleVN-resourcepack.zip (" + SafePaths.FormatBytes(new FileInfo(rpDest).Length) + ").");
                }
                string rpSha256 = SafePaths.ComputeSha256(rpDest);
                RecordManaged(newManaged, rpRel, rpSha1, new FileInfo(rpDest).Length, "payload", rpSha256);
                completedSteps++;

                // Extract optional extras/*
                for (int i = 0; i < extraEntries.Count; i++)
                {
                    ct.ThrowIfCancellationRequested();
                    ZipArchiveEntry exEntry = extraEntries[i];
                    string rel = SafePaths.NormalizeRelativePath(exEntry.FullName.Replace('\\', '/').Substring("extras/".Length));
                    string dest = SafePaths.SafeCombine(gameDir, rel);
                    PayloadReader.ExtractEntryAtomic(exEntry, dest);
                    RecordManaged(newManaged, rel, SafePaths.ComputeSha1(dest), new FileInfo(dest).Length, "extras");
                    result.ExtrasExtracted++;
                    completedSteps++;
                    LogLine(log, "Đã cài file bổ sung: " + rel);
                }

                // Extract optional datapacks/* (for singleplayer offline testing only)
                if (datapackEntries.Count > 0)
                {
                    Directory.CreateDirectory(Path.Combine(gameDir, "datapacks"));
                    for (int i = 0; i < datapackEntries.Count; i++)
                    {
                        ct.ThrowIfCancellationRequested();
                        ZipArchiveEntry dpEntry = datapackEntries[i];
                        string rel = SafePaths.NormalizeRelativePath(dpEntry.FullName.Replace('\\', '/'));
                        string dest = SafePaths.SafeCombine(gameDir, rel);
                        PayloadReader.ExtractEntryAtomic(dpEntry, dest);
                        RecordManaged(newManaged, rel, SafePaths.ComputeSha1(dest), new FileInfo(dest).Length, "datapack");
                        result.DatapacksExtracted++;
                        completedSteps++;
                        LogLine(log, "Đã cài datapack offline: " + Path.GetFileName(rel));
                    }
                }

                // Step B: Parallel download of remaining files (6 workers, strict HTTPS allowlist, retry 3x)
                if (toDownload.Count > 0)
                {
                    LogLine(log, "Bắt đầu tải " + toDownload.Count + " file từ Modrinth CDN (" + MaxDownloadWorkers + " luồng song song)...");
                    var downloadLock = new object();
                    long totalBytesDownloaded = 0;
                    var sw = Stopwatch.StartNew();
                    var failures = new List<string>();

                    using (var handler = new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None, AllowAutoRedirect = false })
                    using (var http = new HttpClient(handler))
                    using (var sem = new SemaphoreSlim(MaxDownloadWorkers, MaxDownloadWorkers))
                    {
                        http.Timeout = TimeSpan.FromMinutes(3);
                        http.DefaultRequestHeaders.TryAddWithoutValidation("User-Agent", "CobbleVN-Installer/" + manifest.Version + " (Windows)");

                        var tasks = new List<Task>(toDownload.Count);
                        for (int i = 0; i < toDownload.Count; i++)
                        {
                            MrpackFileEntry item = toDownload[i];
                            tasks.Add(Task.Run(async () =>
                            {
                                await sem.WaitAsync(ct).ConfigureAwait(false);
                                try
                                {
                                    string dest = SafePaths.SafeCombine(gameDir, item.Path);
                                    await DownloadVerifiedAsync(http, item, dest, bytesDelta =>
                                    {
                                        long curBytes = Interlocked.Add(ref totalBytesDownloaded, bytesDelta);
                                        double secs = Math.Max(0.25, sw.Elapsed.TotalSeconds);
                                        double mbps = (curBytes / (1024.0 * 1024.0)) / secs;
                                        int doneNow = Volatile.Read(ref completedSteps);
                                        EmitProgress(reportProgress, CalcPercent(doneNow, totalSteps), doneNow, totalSteps, mbps,
                                            "Đang tải: " + Path.GetFileName(item.Path));
                                    }, ct).ConfigureAwait(false);

                                    int doneAfter = Interlocked.Increment(ref completedSteps);
                                    double elapsedSecs = Math.Max(0.25, sw.Elapsed.TotalSeconds);
                                    double curMbps = (Interlocked.Read(ref totalBytesDownloaded) / (1024.0 * 1024.0)) / elapsedSecs;

                                    lock (downloadLock)
                                    {
                                        result.DownloadedOnline++;
                                        RecordManaged(newManaged, item.Path, item.Sha1, new FileInfo(dest).Length, "download");
                                    }

                                    EmitProgress(reportProgress, CalcPercent(doneAfter, totalSteps), doneAfter, totalSteps, curMbps,
                                        "Đã tải (" + doneAfter + "/" + totalSteps + "): " + Path.GetFileName(item.Path));
                                }
                                catch (OperationCanceledException)
                                {
                                    throw;
                                }
                                catch (Exception ex)
                                {
                                    lock (downloadLock)
                                    {
                                        failures.Add(item.Path + ": " + ex.Message);
                                    }
                                    LogLine(log, "LỖI tải " + item.Path + ": " + ex.Message);
                                }
                                finally
                                {
                                    sem.Release();
                                }
                            }, ct));
                        }

                        Task.WaitAll(tasks.ToArray(), ct);
                    }

                    if (failures.Count > 0)
                    {
                        throw new IOException("Không tải được " + failures.Count + " file (thử kiểm tra mạng và bấm 'Kiểm tra / Sửa lỗi'):\n- " +
                                              string.Join("\n- ", failures.GetRange(0, Math.Min(5, failures.Count))));
                    }
                    LogLine(log, "Tải hoàn tất " + result.DownloadedOnline + " file (" + SafePaths.FormatBytes(totalBytesDownloaded) + ").");
                }
                else if (result.SkippedOfflineOnly > 0)
                {
                    LogLine(log, "Chế độ offline-only: bỏ qua " + result.SkippedOfflineOnly + " file chưa có sẵn trong payload.");
                }

                // Step C: Clean up obsolete managed files from previous versions without touching user's personal mods
                foreach (var kv in prevManaged)
                {
                    string oldRel = kv.Key;
                    if (newManaged.ContainsKey(oldRel)) continue;
                    // Never delete config overrides or user settings during update unless exact managed sha1 matches
                    string oldDest;
                    try { oldDest = SafePaths.SafeCombine(gameDir, oldRel); } catch { continue; }
                    if (!File.Exists(oldDest)) continue;

                    string recordedSha1 = kv.Value;
                    string actualSha1 = SafePaths.ComputeSha1(oldDest);
                    if (!string.IsNullOrEmpty(recordedSha1) && SafePaths.ConstantTimeHexEquals(recordedSha1, actualSha1))
                    {
                        File.Delete(oldDest);
                        result.ObsoleteRemoved++;
                        LogLine(log, "Đã dọn file cũ không còn dùng: " + oldRel);
                    }
                }

                // Step D: Patch options.txt (preserve keybinds, place file/CobbleVN-resourcepack.zip LAST!)
                EmitProgress(reportProgress, 91, totalSteps, totalSteps, 0, "Đang cấu hình options.txt & shader Iris...");
                List<string> orderedHdPacks = (options.InstallHdResourcePacks && options.Preset != InstallPreset.Lite)
                    ? (manifest.HdResourcePacks != null && manifest.HdResourcePacks.Count > 0 ? manifest.HdResourcePacks : hdPackNames)
                    : new List<string>();
                PatchOptionsTxt(Path.Combine(gameDir, "options.txt"), orderedHdPacks, options.Preset);
                LogLine(log, "Đã cập nhật options.txt (tự bật file/" + CobbleVnResourcePackFile + " ở ưu tiên cao nhất).");

                // Step E: Write config/iris.properties
                bool enableShaders = (options.Preset == InstallPreset.Full) && options.InstallShaders;
                string shaderFile = string.IsNullOrWhiteSpace(detectedShaderName)
                    ? "ComplementaryUnbound_r5.10.zip"
                    : detectedShaderName;
                WriteIrisProperties(Path.Combine(gameDir, "config", "iris.properties"), enableShaders, shaderFile);
                LogLine(log, "Đã ghi config/iris.properties (enableShaders=" + (enableShaders ? "true" : "false") + ", shaderPack=" + shaderFile + ").");

                // Step F: Write binary NBT servers.dat
                if (options.AddServer)
                {
                    EmitProgress(reportProgress, 94, totalSteps, totalSteps, 0, "Đang thêm máy chủ vào servers.dat...");
                    NbtServers.UpsertServer(Path.Combine(gameDir, "servers.dat"), serverName, serverIp, 0, log);
                    LogLine(log, "Đã thêm/cập nhật server '" + serverName + "' (" + serverIp + ") vào servers.dat.");
                }

                // Step G: Upsert Official Launcher launcher_profiles.json & TLauncherProfiles.json
                EmitProgress(reportProgress, 96, totalSteps, totalSteps, 0, "Đang cấu hình hồ sơ Launcher...");
                string javaArgs = "-Xmx" + ramGb + "G -Xms2G -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200";

                string lpPath = Path.Combine(mcDir, "launcher_profiles.json");
                bool createdLp;
                string lpBackup = UpsertLauncherProfiles(lpPath, versionId, serverName, gameDir, javaArgs, true, ts, out createdLp, log);

                string tlpPath = Path.Combine(mcDir, "TLauncherProfiles.json");
                bool createdTlp = false;
                string tlpBackup = null;
                if (File.Exists(tlpPath))
                {
                    tlpBackup = UpsertLauncherProfiles(tlpPath, versionId, serverName, gameDir, javaArgs, false, ts, out createdTlp, log);
                }

                // Step H: Optional TLauncher standard mirror mode (sync into .minecraft/ with full backup)
                string mirrorBackupDir = null;
                string savedMirrorBackupDir = null;
                var mirroredFiles = new List<string>();
                if (options.LauncherMode == LauncherMode.TLauncherMirror)
                {
                    EmitProgress(reportProgress, 98, totalSteps, totalSteps, 0, "Đang đồng bộ sang .minecraft (có backup cũ)...");
                    // Remove obsolete previously mirrored resourcepacks/shaderpacks that are no longer managed
                    var desiredMirrorSet = new HashSet<string>(newManaged.Keys, StringComparer.OrdinalIgnoreCase);
                    for (int i = 0; i < prevMirroredFiles.Count; i++)
                    {
                        string oldRel = prevMirroredFiles[i];
                        if (desiredMirrorSet.Contains(oldRel)) continue;
                        if (!oldRel.StartsWith("resourcepacks/", StringComparison.OrdinalIgnoreCase) &&
                            !oldRel.StartsWith("shaderpacks/", StringComparison.OrdinalIgnoreCase))
                        {
                            continue;
                        }
                        try
                        {
                            string stale = SafePaths.SafeCombine(mcDir, oldRel);
                            if (File.Exists(stale))
                            {
                                File.Delete(stale);
                                LogLine(log, "Đã dọn gói mirror cũ: " + oldRel);
                            }
                        }
                        catch { }
                    }

                    mirrorBackupDir = Path.Combine(mcDir, "cobblevn-backup-" + ts);
                    bool hasValidPrevBackup = false;
                    if (!string.IsNullOrWhiteSpace(prevMirrorBackupDir) && Directory.Exists(prevMirrorBackupDir))
                    {
                        string fullPrevCheck = Path.GetFullPath(prevMirrorBackupDir);
                        string fullMcPrefixCheck = mcDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                        hasValidPrevBackup = fullPrevCheck.StartsWith(fullMcPrefixCheck, StringComparison.OrdinalIgnoreCase);
                    }
                    var prevMirrorSet = new HashSet<string>(prevMirroredFiles, StringComparer.OrdinalIgnoreCase);
                    bool createdNewBackup = MirrorToRootMinecraftDir(mcDir, gameDir, newManaged.Keys, orderedHdPacks, options.Preset,
                        options.AddServer, serverName, serverIp, mirrorBackupDir, mirroredFiles, prevMirrorSet, hasValidPrevBackup, log);

                    // Preserve the earliest existing pre-CobbleVN backup across repeated updates so --uninstall restores original user files
                    savedMirrorBackupDir = hasValidPrevBackup ? prevMirrorBackupDir : (createdNewBackup ? mirrorBackupDir : null);
                    result.MirrorBackupDir = createdNewBackup ? mirrorBackupDir : savedMirrorBackupDir;
                    if (hasValidPrevBackup)
                    {
                        LogLine(log, "Giữ nguyên tham chiếu bản sao lưu gốc: " + Path.GetFileName(prevMirrorBackupDir) + ".");
                    }
                }

                // Step I: Persist .cobblevn-managed.json
                var managedDoc = new Dictionary<string, object>();
                managedDoc["schemaVersion"] = 1;
                managedDoc["version"] = manifest.Version;
                managedDoc["versionId"] = versionId;
                managedDoc["installedAtUtc"] = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ");
                managedDoc["preset"] = options.Preset.ToString().ToLowerInvariant();
                managedDoc["ramGb"] = ramGb;
                managedDoc["serverIp"] = serverIp;
                managedDoc["launcherMode"] = options.LauncherMode.ToString();
                managedDoc["createdLauncherProfiles"] = createdLp;
                managedDoc["launcherProfilesBackup"] = lpBackup ?? string.Empty;
                managedDoc["tlauncherProfilesBackup"] = tlpBackup ?? string.Empty;
                managedDoc["mirrorBackupDir"] = savedMirrorBackupDir ?? string.Empty;
                managedDoc["mirroredFiles"] = mirroredFiles;
                managedDoc["files"] = newManaged;

                SafePaths.WriteUtf8NoBomAtomic(Path.Combine(gameDir, ManagedFileName), JsonUtil.SerializePretty(managedDoc));

                EmitProgress(reportProgress, 100, totalSteps, totalSteps, 0, "Cài đặt hoàn tất! Mở launcher chọn " + versionId + ".");
                LogLine(log, "HOÀN TẤT cài đặt " + versionId + "!");
                result.Success = true;
                return result;
            }
        }

        public static VerifyResult VerifyInstallation(string exePath, string minecraftDir, Action<string> log)
        {
            var res = new VerifyResult { Issues = new List<string>() };
            string mcDir = Path.GetFullPath(minecraftDir);

            using (var payload = PayloadReader.OpenAndVerify(exePath, true))
            {
                res.PayloadValid = true;
                PayloadManifest manifest = payload.Manifest;
                string versionId = string.IsNullOrWhiteSpace(manifest.VersionId) ? DefaultVersionId : manifest.VersionId;
                string gameDir = SafePaths.SafeCombine(mcDir, "versions/" + versionId);

                res.VersionJsonOk = File.Exists(Path.Combine(gameDir, versionId + ".json"));
                if (!res.VersionJsonOk) res.Issues.Add("Thiếu " + versionId + ".json");

                res.TLauncherJsonOk = File.Exists(Path.Combine(gameDir, "TLauncherAdditional.json"));
                if (!res.TLauncherJsonOk) res.Issues.Add("Thiếu TLauncherAdditional.json");

                string rpPath = Path.Combine(gameDir, "resourcepacks", CobbleVnResourcePackFile);
                if (File.Exists(rpPath))
                {
                    if (string.IsNullOrEmpty(manifest.CobbleVnResourcePackSha1) ||
                        SafePaths.ConstantTimeHexEquals(SafePaths.ComputeSha1(rpPath), manifest.CobbleVnResourcePackSha1))
                    {
                        res.ResourcePackOk = true;
                    }
                    else
                    {
                        res.Issues.Add("CobbleVN-resourcepack.zip sai SHA-1 (bị hỏng)");
                        res.CorruptedCount++;
                    }
                }
                else
                {
                    res.Issues.Add("Thiếu CobbleVN-resourcepack.zip");
                    res.MissingCount++;
                }

                string tempMrpack = Path.Combine(Path.GetTempPath(), "cobblevn-verify-" + Guid.NewGuid().ToString("N") + ".mrpack");
                try
                {
                    ZipArchiveEntry mrEntry = payload.Archive.GetEntry(manifest.MrpackEntry);
                    PayloadReader.ExtractEntryAtomic(mrEntry, tempMrpack);
                    using (ZipArchive mr = ZipFile.OpenRead(tempMrpack))
                    {
                        string idxText;
                        using (var sr = new StreamReader(mr.GetEntry("modrinth.index.json").Open(), Encoding.UTF8))
                        {
                            idxText = sr.ReadToEnd();
                        }
                        var files = ParseMrpackFiles(idxText);
                        for (int i = 0; i < files.Count; i++)
                        {
                            MrpackFileEntry f = files[i];
                            string norm = SafePaths.NormalizeRelativePath(f.Path);
                            bool required = norm.StartsWith("mods/", StringComparison.OrdinalIgnoreCase);
                            string dest = SafePaths.SafeCombine(gameDir, norm);
                            if (!File.Exists(dest))
                            {
                                if (required)
                                {
                                    res.MissingCount++;
                                    res.Issues.Add("Thiếu mod: " + Path.GetFileName(norm));
                                }
                                continue;
                            }
                            if (!string.IsNullOrEmpty(f.Sha1) && !SafePaths.ConstantTimeHexEquals(SafePaths.ComputeSha1(dest), f.Sha1))
                            {
                                res.CorruptedCount++;
                                res.Issues.Add("Sai SHA-1: " + norm);
                            }
                            else
                            {
                                res.ValidCount++;
                            }
                        }
                    }
                }
                finally
                {
                    if (File.Exists(tempMrpack))
                    {
                        try { File.Delete(tempMrpack); } catch { }
                    }
                }
            }

            if (log != null)
            {
                log("Kiểm tra xong: " + res.ValidCount + " hợp lệ, " + res.MissingCount + " thiếu, " + res.CorruptedCount + " lỗi SHA-1.");
            }
            return res;
        }

        public static void Uninstall(string minecraftDir, Action<string> log)
        {
            string mcDir = Path.GetFullPath(minecraftDir);
            string versionId = DefaultVersionId;
            string gameDir = SafePaths.SafeCombine(mcDir, "versions/" + versionId);
            string managedPath = Path.Combine(gameDir, ManagedFileName);

            bool createdLp = false;
            string lpBackup = string.Empty;
            string tlpBackup = string.Empty;
            string mirrorBackupDir = string.Empty;
            var mirroredFiles = new List<string>();

            if (File.Exists(managedPath))
            {
                try
                {
                    var doc = JsonUtil.ParseObject(File.ReadAllText(managedPath, Encoding.UTF8));
                    createdLp = JsonUtil.GetBool(doc, "createdLauncherProfiles", false);
                    lpBackup = JsonUtil.GetString(doc, "launcherProfilesBackup", string.Empty);
                    tlpBackup = JsonUtil.GetString(doc, "tlauncherProfilesBackup", string.Empty);
                    mirrorBackupDir = JsonUtil.GetString(doc, "mirrorBackupDir", string.Empty);
                    mirroredFiles = JsonUtil.GetStringList(doc, "mirroredFiles");
                }
                catch (Exception ex)
                {
                    LogLine(log, "Cảnh báo: không đọc được .cobblevn-managed.json: " + ex.Message);
                }
            }

            // Remove profile from launcher_profiles.json (preserving all user's profiles!)
            RemoveProfileFromLauncherJson(Path.Combine(mcDir, "launcher_profiles.json"), createdLp, lpBackup, log);
            RemoveProfileFromLauncherJson(Path.Combine(mcDir, "TLauncherProfiles.json"), false, tlpBackup, log);

            // Clean up mirrored files if TLauncher mirror mode was used & restore backup
            for (int i = 0; i < mirroredFiles.Count; i++)
            {
                try
                {
                    string target = SafePaths.SafeCombine(mcDir, mirroredFiles[i]);
                    if (File.Exists(target))
                    {
                        File.Delete(target);
                    }
                }
                catch { }
            }

            if (!string.IsNullOrWhiteSpace(mirrorBackupDir) && Directory.Exists(mirrorBackupDir))
            {
                string fullBackup = Path.GetFullPath(mirrorBackupDir);
                string fullMc = mcDir.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                if (fullBackup.StartsWith(fullMc, StringComparison.OrdinalIgnoreCase))
                {
                    RestoreDirectory(fullBackup, mcDir, log);
                    try { Directory.Delete(fullBackup, true); } catch { }
                    LogLine(log, "Đã khôi phục bản sao lưu từ " + Path.GetFileName(fullBackup) + ".");
                }
            }

            // Safely remove versions/CobbleVN-1.21.1/
            if (Directory.Exists(gameDir))
            {
                string leaf = Path.GetFileName(gameDir.TrimEnd(Path.DirectorySeparatorChar));
                if (string.Equals(leaf, versionId, StringComparison.OrdinalIgnoreCase))
                {
                    Directory.Delete(gameDir, true);
                    LogLine(log, "Đã xoá thư mục phiên bản " + gameDir + ".");
                }
            }
            else
            {
                LogLine(log, "Không tìm thấy thư mục " + gameDir + " (đã gỡ trước đó).");
            }
        }

        private static async Task DownloadVerifiedAsync(
            HttpClient http,
            MrpackFileEntry item,
            string dest,
            Action<long> onBytes,
            CancellationToken ct)
        {
            if (item.Downloads == null || item.Downloads.Count == 0)
            {
                throw new InvalidDataException("Không có URL tải xuống.");
            }

            var allowedUrls = new List<string>();
            for (int i = 0; i < item.Downloads.Count; i++)
            {
                if (SafePaths.IsAllowedDownloadUrl(item.Downloads[i]))
                {
                    allowedUrls.Add(item.Downloads[i]);
                }
            }
            if (allowedUrls.Count == 0)
            {
                throw new System.Security.SecurityException("Bị chặn vì URL không nằm trong allowlist HTTPS an toàn (Modrinth/GitHub).");
            }

            Exception lastError = null;
            for (int attempt = 1; attempt <= MaxRetries; attempt++)
            {
                ct.ThrowIfCancellationRequested();
                string url = allowedUrls[(attempt - 1) % allowedUrls.Count];
                string part = dest + ".part-" + Guid.NewGuid().ToString("N").Substring(0, 8);
                try
                {
                    string parent = Path.GetDirectoryName(dest);
                    if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
                    {
                        Directory.CreateDirectory(parent);
                    }

                    string currentUrl = url;
                    HttpResponseMessage resp = null;
                    try
                    {
                        for (int hop = 0; hop <= 5; hop++)
                        {
                            if (!SafePaths.IsAllowedDownloadUrl(currentUrl))
                            {
                                throw new System.Security.SecurityException("Chặn chuyển hướng tới host ngoài allowlist: " + currentUrl);
                            }
                            using (var req = new HttpRequestMessage(HttpMethod.Get, currentUrl))
                            {
                                resp = await http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
                            }
                            int code = (int)resp.StatusCode;
                            if ((code == 301 || code == 302 || code == 303 || code == 307 || code == 308) && resp.Headers.Location != null)
                            {
                                Uri nextUri = resp.Headers.Location.IsAbsoluteUri
                                    ? resp.Headers.Location
                                    : new Uri(new Uri(currentUrl), resp.Headers.Location);
                                resp.Dispose();
                                resp = null;
                                currentUrl = nextUri.AbsoluteUri;
                                continue;
                            }
                            break;
                        }
                        if (resp == null)
                        {
                            throw new HttpRequestException("Quá nhiều lần chuyển hướng HTTP.");
                        }
                        if (!resp.IsSuccessStatusCode)
                        {
                            throw new HttpRequestException("HTTP " + (int)resp.StatusCode + " " + resp.ReasonPhrase);
                        }
                        byte[] buf = new byte[65536];
                        using (var netStream = await resp.Content.ReadAsStreamAsync().ConfigureAwait(false))
                        using (var fs = new FileStream(part, FileMode.Create, FileAccess.Write, FileShare.None, 65536))
                        {
                            int read;
                            while ((read = await netStream.ReadAsync(buf, 0, buf.Length, ct).ConfigureAwait(false)) > 0)
                            {
                                await fs.WriteAsync(buf, 0, read, ct).ConfigureAwait(false);
                                if (onBytes != null) onBytes(read);
                            }
                        }
                    }
                    finally
                    {
                        if (resp != null) resp.Dispose();
                    }

                    VerifyHashes(part, item.Sha1, item.Sha512, item.Path);
                    SafePaths.AtomicMove(part, dest);
                    return;
                }
                catch (OperationCanceledException)
                {
                    if (File.Exists(part)) { try { File.Delete(part); } catch { } }
                    throw;
                }
                catch (Exception ex)
                {
                    if (File.Exists(part)) { try { File.Delete(part); } catch { } }
                    lastError = ex;
                }

                if (attempt < MaxRetries)
                {
                    int delayMs = 1000 * (1 << (attempt - 1));
                    await Task.Delay(delayMs, ct).ConfigureAwait(false);
                }
            }

            throw lastError ?? new IOException("Tải thất bại sau " + MaxRetries + " lần thử.");
        }

        private static void VerifyHashes(string filePath, string expectedSha1, string expectedSha512, string label)
        {
            if (!string.IsNullOrEmpty(expectedSha1))
            {
                string actual1 = SafePaths.ComputeSha1(filePath);
                if (!SafePaths.ConstantTimeHexEquals(actual1, expectedSha1))
                {
                    throw new InvalidDataException("SHA-1 không khớp cho " + label + " (thực tế " + actual1 + ").");
                }
            }
            if (!string.IsNullOrEmpty(expectedSha512))
            {
                string actual512 = SafePaths.ComputeSha512(filePath);
                if (!SafePaths.ConstantTimeHexEquals(actual512, expectedSha512))
                {
                    throw new InvalidDataException("SHA-512 không khớp cho " + label + ".");
                }
            }
        }

        private static List<MrpackFileEntry> ParseMrpackFiles(string indexJson)
        {
            var result = new List<MrpackFileEntry>();
            var root = JsonUtil.ParseObject(indexJson);
            if (!root.ContainsKey("files") || !(root["files"] is IEnumerable))
            {
                return result;
            }
            foreach (object obj in (IEnumerable)root["files"])
            {
                var fd = obj as Dictionary<string, object>;
                if (fd == null) continue;
                var entry = new MrpackFileEntry
                {
                    Path = JsonUtil.GetString(fd, "path", string.Empty),
                    FileSize = JsonUtil.GetLong(fd, "fileSize", 0),
                    Downloads = JsonUtil.GetStringList(fd, "downloads")
                };
                if (fd.ContainsKey("hashes") && fd["hashes"] is Dictionary<string, object>)
                {
                    var hd = (Dictionary<string, object>)fd["hashes"];
                    entry.Sha1 = JsonUtil.GetString(hd, "sha1", string.Empty);
                    entry.Sha512 = JsonUtil.GetString(hd, "sha512", string.Empty);
                }
                if (!string.IsNullOrWhiteSpace(entry.Path))
                {
                    result.Add(entry);
                }
            }
            return result;
        }

        public static void PatchOptionsTxt(string optionsPath, List<string> hdPackFilenames, InstallPreset preset)
        {
            var lines = new List<string>();
            if (File.Exists(optionsPath))
            {
                lines.AddRange(File.ReadAllLines(optionsPath, Encoding.UTF8));
            }

            var existingPacks = new List<string>();
            int rpLineIdx = -1;
            for (int i = 0; i < lines.Count; i++)
            {
                if (lines[i].StartsWith("resourcePacks:", StringComparison.Ordinal))
                {
                    rpLineIdx = i;
                    string rawArr = lines[i].Substring("resourcePacks:".Length).Trim();
                    try
                    {
                        object parsed = JsonUtil.Parse(rawArr);
                        var en = parsed as IEnumerable;
                        if (en != null && !(parsed is string))
                        {
                            foreach (object item in en)
                            {
                                if (item != null) existingPacks.Add(Convert.ToString(item));
                            }
                        }
                    }
                    catch { }
                    break;
                }
            }

            string cvnToken = "file/" + CobbleVnResourcePackFile;
            var merged = new List<string>();
            Action<string> addUnique = token =>
            {
                for (int k = 0; k < merged.Count; k++)
                {
                    if (string.Equals(merged[k], token, StringComparison.OrdinalIgnoreCase)) return;
                }
                merged.Add(token);
            };

            addUnique("vanilla");
            addUnique("fabric");

            // Keep user's custom resource packs except CobbleVN (which must be LAST) and disabled HD packs in Lite mode
            var knownHdSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
            {
                "file/Classic Grass.zip",
                "file/Better Leaves.zip",
                "file/Fresh Moves.zip",
                "file/PokeRods3D.zip",
                "file/Emissive Cobblemon Ores.zip",
                "file/Canon PC Wallpapers.zip"
            };

            for (int i = 0; i < existingPacks.Count; i++)
            {
                string tok = existingPacks[i];
                if (string.Equals(tok, cvnToken, StringComparison.OrdinalIgnoreCase)) continue;
                if (preset == InstallPreset.Lite && knownHdSet.Contains(tok)) continue;
                addUnique(tok);
            }

            if (hdPackFilenames != null && preset != InstallPreset.Lite)
            {
                for (int i = 0; i < hdPackFilenames.Count; i++)
                {
                    string f = hdPackFilenames[i];
                    if (string.IsNullOrWhiteSpace(f)) continue;
                    string tok = f.StartsWith("file/", StringComparison.OrdinalIgnoreCase) ? f : "file/" + f;
                    if (string.Equals(tok, cvnToken, StringComparison.OrdinalIgnoreCase)) continue;
                    addUnique(tok);
                }
            }

            // Highest priority in Minecraft resourcePacks array = LAST element
            merged.Add(cvnToken);
            string rpLine = "resourcePacks:" + JsonUtil.SerializeCompact(merged);

            if (rpLineIdx >= 0)
            {
                lines[rpLineIdx] = rpLine;
            }
            else
            {
                lines.Add(rpLine);
            }

            if (preset == InstallPreset.Lite)
            {
                SetOptionLine(lines, "renderDistance", "6");
                SetOptionLine(lines, "simulationDistance", "5");
                SetOptionLine(lines, "particles", "2");
            }

            string content = string.Join("\n", lines) + "\n";
            SafePaths.WriteUtf8NoBomAtomic(optionsPath, content);
        }

        private static void SetOptionLine(List<string> lines, string key, string val)
        {
            string prefix = key + ":";
            for (int i = 0; i < lines.Count; i++)
            {
                if (lines[i].StartsWith(prefix, StringComparison.Ordinal))
                {
                    lines[i] = prefix + val;
                    return;
                }
            }
            lines.Add(prefix + val);
        }

        private static void WriteIrisProperties(string irisPath, bool enableShaders, string shaderPackFile)
        {
            var lines = new List<string>();
            if (File.Exists(irisPath))
            {
                lines.AddRange(File.ReadAllLines(irisPath, Encoding.UTF8));
            }
            else
            {
                lines.Add("# Managed by CobbleVN Setup");
            }

            SetPropLine(lines, "enableShaders", enableShaders ? "true" : "false");
            SetPropLine(lines, "shaderPack", shaderPackFile ?? string.Empty);

            SafePaths.WriteUtf8NoBomAtomic(irisPath, string.Join("\n", lines) + "\n");
        }

        private static void SetPropLine(List<string> lines, string key, string val)
        {
            string prefix = key + "=";
            for (int i = 0; i < lines.Count; i++)
            {
                if (lines[i].StartsWith(prefix, StringComparison.Ordinal))
                {
                    lines[i] = prefix + val;
                    return;
                }
            }
            lines.Add(prefix + val);
        }

        private static string UpsertLauncherProfiles(
            string jsonPath,
            string versionId,
            string displayName,
            string gameDir,
            string javaArgs,
            bool createIfMissing,
            string ts,
            out bool createdNew,
            Action<string> log)
        {
            createdNew = false;
            string backupPath = null;
            Dictionary<string, object> root = null;

            if (File.Exists(jsonPath))
            {
                backupPath = jsonPath + ".bak-" + ts;
                try
                {
                    File.Copy(jsonPath, backupPath, true);
                }
                catch (Exception ex)
                {
                    LogLine(log, "Cảnh báo: không backup được " + Path.GetFileName(jsonPath) + ": " + ex.Message);
                    backupPath = null;
                }

                try
                {
                    root = JsonUtil.ParseObject(File.ReadAllText(jsonPath, Encoding.UTF8));
                }
                catch (Exception ex)
                {
                    LogLine(log, "Cảnh báo: không parse được " + Path.GetFileName(jsonPath) + " (" + ex.Message + "), tạo cấu trúc mới (đã backup).");
                    root = null;
                }
            }
            else
            {
                if (!createIfMissing) return null;
                createdNew = true;
            }

            if (root == null)
            {
                root = new Dictionary<string, object>();
                root["profiles"] = new Dictionary<string, object>();
                root["settings"] = new Dictionary<string, object>();
                root["version"] = 3;
            }

            Dictionary<string, object> profiles = null;
            if (root.ContainsKey("profiles"))
            {
                profiles = root["profiles"] as Dictionary<string, object>;
            }
            if (profiles == null)
            {
                profiles = new Dictionary<string, object>();
                root["profiles"] = profiles;
            }

            string nowIso = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
            Dictionary<string, object> existing = null;
            if (profiles.ContainsKey(ProfileKey))
            {
                existing = profiles[ProfileKey] as Dictionary<string, object>;
            }
            string createdIso = existing != null ? JsonUtil.GetString(existing, "created", nowIso) : nowIso;

            var profile = new Dictionary<string, object>();
            profile["created"] = createdIso;
            profile["gameDir"] = gameDir;
            profile["javaArgs"] = javaArgs;
            profile["lastUsed"] = nowIso;
            profile["lastVersionId"] = versionId;
            profile["name"] = displayName;
            profile["type"] = "custom";

            profiles[ProfileKey] = profile;

            SafePaths.WriteUtf8NoBomAtomic(jsonPath, JsonUtil.SerializePretty(root));
            LogLine(log, "Đã cập nhật hồ sơ '" + ProfileKey + "' trong " + Path.GetFileName(jsonPath) + " (" + javaArgs.Split(' ')[0] + ").");
            return backupPath;
        }

        private static void RemoveProfileFromLauncherJson(string jsonPath, bool wasCreatedByUs, string backupPath, Action<string> log)
        {
            if (!File.Exists(jsonPath)) return;
            try
            {
                var root = JsonUtil.ParseObject(File.ReadAllText(jsonPath, Encoding.UTF8));
                var profiles = root.ContainsKey("profiles") ? root["profiles"] as Dictionary<string, object> : null;
                if (profiles != null && profiles.ContainsKey(ProfileKey))
                {
                    profiles.Remove(ProfileKey);
                    if (wasCreatedByUs && profiles.Count == 0)
                    {
                        File.Delete(jsonPath);
                        LogLine(log, "Đã xoá " + Path.GetFileName(jsonPath) + " do trình cài đặt tạo mới.");
                    }
                    else
                    {
                        SafePaths.WriteUtf8NoBomAtomic(jsonPath, JsonUtil.SerializePretty(root));
                        LogLine(log, "Đã gỡ hồ sơ '" + ProfileKey + "' khỏi " + Path.GetFileName(jsonPath) + " (giữ nguyên hồ sơ khác).");
                    }
                }
            }
            catch
            {
                if (!string.IsNullOrEmpty(backupPath) && File.Exists(backupPath))
                {
                    File.Copy(backupPath, jsonPath, true);
                    LogLine(log, "Đã khôi phục " + Path.GetFileName(jsonPath) + " từ bản sao lưu.");
                }
            }
        }

        private static bool MirrorToRootMinecraftDir(
            string mcDir,
            string gameDir,
            IEnumerable<string> managedRelPaths,
            List<string> hdPacks,
            InstallPreset preset,
            bool addServer,
            string serverName,
            string serverIp,
            string backupDir,
            List<string> mirroredFiles,
            HashSet<string> prevMirrorSet,
            bool skipBackupOfManagedFiles,
            Action<string> log)
        {
            bool backedUpAnything = false;

            // Backup unmanaged existing jars in .minecraft/mods first so old incompatible mods never crash Fabric
            // (Skip re-backing up jars previously mirrored by CobbleVN to avoid wasting ~700 MB on repeat updates!)
            string rootMods = Path.Combine(mcDir, "mods");
            if (Directory.Exists(rootMods))
            {
                string[] existingMods = Directory.GetFiles(rootMods, "*.jar", SearchOption.TopDirectoryOnly);
                if (existingMods.Length > 0)
                {
                    int backedCount = 0;
                    int replacedCount = 0;
                    for (int i = 0; i < existingMods.Length; i++)
                    {
                        string file = existingMods[i];
                        string name = Path.GetFileName(file);
                        string relKey = "mods/" + name;
                        bool wasManaged = skipBackupOfManagedFiles && prevMirrorSet != null && prevMirrorSet.Contains(relKey);
                        if (!wasManaged)
                        {
                            string bkMods = Path.Combine(backupDir, "mods");
                            Directory.CreateDirectory(bkMods);
                            File.Copy(file, Path.Combine(bkMods, name), true);
                            backedUpAnything = true;
                            backedCount++;
                        }
                        else
                        {
                            replacedCount++;
                        }
                        File.Delete(file);
                    }
                    if (backedCount > 0)
                    {
                        LogLine(log, "Đã sao lưu " + backedCount + " mod cũ trong .minecraft\\mods sang " + Path.GetFileName(backupDir) + ".");
                    }
                    if (replacedCount > 0)
                    {
                        LogLine(log, "Đã thay mới " + replacedCount + " mod CobbleVN cũ (không tạo bản sao lưu trùng lặp).");
                    }
                }
            }

            foreach (string rel in managedRelPaths)
            {
                string src = SafePaths.SafeCombine(gameDir, rel);
                if (!File.Exists(src)) continue;
                string dst = SafePaths.SafeCombine(mcDir, rel);
                if (File.Exists(dst))
                {
                    bool wasManaged = skipBackupOfManagedFiles && prevMirrorSet != null && prevMirrorSet.Contains(rel.Replace('\\', '/'));
                    if (!wasManaged)
                    {
                        string bk = SafePaths.SafeCombine(backupDir, rel);
                        Directory.CreateDirectory(Path.GetDirectoryName(bk));
                        File.Copy(dst, bk, true);
                        backedUpAnything = true;
                    }
                }
                Directory.CreateDirectory(Path.GetDirectoryName(dst));
                File.Copy(src, dst, true);
                mirroredFiles.Add(rel);
            }

            string rootOptions = Path.Combine(mcDir, "options.txt");
            if (File.Exists(rootOptions) && !skipBackupOfManagedFiles)
            {
                Directory.CreateDirectory(backupDir);
                File.Copy(rootOptions, Path.Combine(backupDir, "options.txt"), true);
                backedUpAnything = true;
            }
            PatchOptionsTxt(rootOptions, hdPacks, preset);

            if (addServer)
            {
                string rootServers = Path.Combine(mcDir, "servers.dat");
                if (File.Exists(rootServers) && !skipBackupOfManagedFiles)
                {
                    Directory.CreateDirectory(backupDir);
                    File.Copy(rootServers, Path.Combine(backupDir, "servers.dat"), true);
                    backedUpAnything = true;
                }
                NbtServers.UpsertServer(rootServers, serverName, serverIp, 0, log);
            }

            LogLine(log, "Đã đồng bộ " + mirroredFiles.Count + " file sang " + mcDir +
                (backedUpAnything ? " (backup: " + Path.GetFileName(backupDir) + ")." : " (giữ nguyên backup gốc)."));
            return backedUpAnything;
        }

        private static void RestoreDirectory(string backupRoot, string destRoot, Action<string> log)
        {
            string[] files = Directory.GetFiles(backupRoot, "*", SearchOption.AllDirectories);
            string basePrefix = backupRoot.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            for (int i = 0; i < files.Length; i++)
            {
                string full = files[i];
                if (!full.StartsWith(basePrefix, StringComparison.OrdinalIgnoreCase)) continue;
                string rel = full.Substring(basePrefix.Length);
                try
                {
                    string dst = SafePaths.SafeCombine(destRoot, rel);
                    Directory.CreateDirectory(Path.GetDirectoryName(dst));
                    File.Copy(full, dst, true);
                }
                catch (Exception ex)
                {
                    LogLine(log, "Cảnh báo khôi phục " + rel + ": " + ex.Message);
                }
            }
        }

        private static Dictionary<string, string> LoadManagedFiles(string managedPath)
        {
            var map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!File.Exists(managedPath)) return map;
            try
            {
                var doc = JsonUtil.ParseObject(File.ReadAllText(managedPath, Encoding.UTF8));
                var files = doc.ContainsKey("files") ? doc["files"] as Dictionary<string, object> : null;
                if (files != null)
                {
                    foreach (var kv in files)
                    {
                        var meta = kv.Value as Dictionary<string, object>;
                        string sha1 = meta != null ? JsonUtil.GetString(meta, "sha1", string.Empty) : string.Empty;
                        map[kv.Key] = sha1;
                    }
                }
            }
            catch { }
            return map;
        }

        private static void LoadPreviousMirrorState(string managedPath, out string mirrorBackupDir, out List<string> mirroredFiles)
        {
            mirrorBackupDir = string.Empty;
            mirroredFiles = new List<string>();
            if (!File.Exists(managedPath)) return;
            try
            {
                var doc = JsonUtil.ParseObject(File.ReadAllText(managedPath, Encoding.UTF8));
                mirrorBackupDir = JsonUtil.GetString(doc, "mirrorBackupDir", string.Empty);
                mirroredFiles = JsonUtil.GetStringList(doc, "mirroredFiles");
            }
            catch { }
        }

        private static void RecordManaged(
            Dictionary<string, Dictionary<string, object>> map,
            string relPath,
            string sha1,
            long size,
            string source)
        {
            RecordManaged(map, relPath, sha1, size, source, null);
        }

        private static void RecordManaged(
            Dictionary<string, Dictionary<string, object>> map,
            string relPath,
            string sha1,
            long size,
            string source,
            string sha256)
        {
            var meta = new Dictionary<string, object>();
            meta["sha1"] = sha1 ?? string.Empty;
            if (!string.IsNullOrEmpty(sha256))
            {
                meta["sha256"] = sha256;
            }
            meta["size"] = size;
            meta["source"] = source;
            map[relPath] = meta;
        }

        private static int CalcPercent(int done, int total)
        {
            if (total <= 0) return 90;
            int p = 8 + (int)Math.Round((done * 82.0) / total);
            return Math.Max(8, Math.Min(90, p));
        }

        private static void EmitProgress(Action<InstallProgress> cb, int pct, int done, int total, double mbps, string status)
        {
            if (cb == null) return;
            cb(new InstallProgress
            {
                Percent = pct,
                CompletedFiles = done,
                TotalFiles = total,
                SpeedMbps = mbps,
                StatusText = status
            });
        }

        private static void LogLine(Action<string> cb, string msg)
        {
            if (cb != null) cb(msg);
        }
    }
}
