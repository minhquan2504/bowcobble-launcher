using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;

namespace CobbleVN.Installer
{
    internal sealed class SystemInfoSnapshot
    {
        public string DefaultMinecraftDir { get; set; }
        public double TotalRamGb { get; set; }
        public ulong TotalRamBytes { get; set; }
        public bool HasOfficialLauncher { get; set; }
        public bool HasTLauncher { get; set; }
        public bool HasJava21 { get; set; }
        public string Java21Path { get; set; }
        public string Java21Version { get; set; }
        public bool HasVanilla1211 { get; set; }
    }

    internal static class SystemDetector
    {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
        private class MEMORYSTATUSEX
        {
            public uint dwLength;
            public uint dwMemoryLoad;
            public ulong ullTotalPhys;
            public ulong ullAvailPhys;
            public ulong ullTotalPageFile;
            public ulong ullAvailPageFile;
            public ulong ullTotalVirtual;
            public ulong ullAvailVirtual;
            public ulong ullAvailExtendedVirtual;

            public MEMORYSTATUSEX()
            {
                dwLength = (uint)Marshal.SizeOf(typeof(MEMORYSTATUSEX));
            }
        }

        [return: MarshalAs(UnmanagedType.Bool)]
        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern bool GlobalMemoryStatusEx([In, Out] MEMORYSTATUSEX lpBuffer);

        public static string GetDefaultMinecraftDir()
        {
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            return Path.Combine(appData, ".minecraft");
        }

        public static ulong GetTotalPhysicalMemoryBytes()
        {
            try
            {
                var status = new MEMORYSTATUSEX();
                if (GlobalMemoryStatusEx(status))
                {
                    return status.ullTotalPhys;
                }
            }
            catch { }
            return 0;
        }

        public static SystemInfoSnapshot Inspect(string minecraftDir)
        {
            string dir = string.IsNullOrWhiteSpace(minecraftDir) ? GetDefaultMinecraftDir() : minecraftDir;
            ulong totalBytes = GetTotalPhysicalMemoryBytes();
            double totalGb = totalBytes > 0 ? totalBytes / (1024.0 * 1024.0 * 1024.0) : 0.0;

            var snap = new SystemInfoSnapshot
            {
                DefaultMinecraftDir = dir,
                TotalRamBytes = totalBytes,
                TotalRamGb = totalGb,
                HasOfficialLauncher = File.Exists(Path.Combine(dir, "launcher_profiles.json")),
                HasTLauncher = File.Exists(Path.Combine(dir, "tlauncher-2.0.properties")) ||
                               File.Exists(Path.Combine(dir, "TLauncherProfiles.json")),
                HasVanilla1211 = File.Exists(Path.Combine(dir, "versions", "1.21.1", "1.21.1.json"))
            };

            string jPath;
            string jVer;
            if (FindJava21(dir, out jPath, out jVer))
            {
                snap.HasJava21 = true;
                snap.Java21Path = jPath;
                snap.Java21Version = jVer;
            }
            return snap;
        }

        public static int RecommendRamGb(double totalRamGb)
        {
            if (totalRamGb <= 0) return 4;
            if (totalRamGb < 7.0) return 3;
            return 4;
        }

        public static bool IsRamRisky(int selectedRamGb, double totalRamGb)
        {
            if (totalRamGb <= 0) return false;
            return selectedRamGb > (totalRamGb * 0.65);
        }

        private static bool FindJava21(string mcDir, out string foundPath, out string foundVersion)
        {
            foundPath = null;
            foundVersion = null;

            var candidates = new List<string>();
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string progFiles86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);

            // Mojang bundled java-runtime-delta (Java 21)
            AddRuntimeSubdirs(candidates, Path.Combine(localApp, @"Packages\Microsoft.4297127D64EC6_8wekyb3d8bbwe\LocalCache\Local\runtime\java-runtime-delta"));
            AddRuntimeSubdirs(candidates, Path.Combine(progFiles86, @"Minecraft Launcher\runtime\java-runtime-delta"));
            AddRuntimeSubdirs(candidates, Path.Combine(mcDir, @"runtime\java-runtime-delta"));
            AddRuntimeSubdirs(candidates, Path.Combine(mcDir, @"runtime\jre-legacy"));

            // JAVA_HOME
            string javaHome = Environment.GetEnvironmentVariable("JAVA_HOME");
            if (!string.IsNullOrWhiteSpace(javaHome))
            {
                candidates.Add(javaHome.Trim());
            }

            // Standard system installations
            string[] roots = new[]
            {
                Path.Combine(progFiles, "Eclipse Adoptium"),
                Path.Combine(progFiles, "Java"),
                Path.Combine(progFiles, "Microsoft"),
                Path.Combine(progFiles, "Zulu"),
                Path.Combine(progFiles, "BellSoft"),
                Path.Combine(progFiles, "Temurin")
            };
            for (int i = 0; i < roots.Length; i++)
            {
                try
                {
                    if (Directory.Exists(roots[i]))
                    {
                        string[] sub = Directory.GetDirectories(roots[i]);
                        for (int j = 0; j < sub.Length; j++) candidates.Add(sub[j]);
                    }
                }
                catch { }
            }

            // Check fast via "release" file first
            for (int i = 0; i < candidates.Count; i++)
            {
                string home = candidates[i];
                string javaExe = Path.Combine(home, "bin", "java.exe");
                if (!File.Exists(javaExe)) continue;

                string ver = ReadJavaVersionFromReleaseFile(Path.Combine(home, "release"));
                if (IsJava21Version(ver))
                {
                    foundPath = javaExe;
                    foundVersion = ver;
                    return true;
                }
            }

            // Fallback: check java.exe on PATH
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            string[] dirs = pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < dirs.Length; i++)
            {
                string d = dirs[i].Trim().Trim('"');
                if (string.IsNullOrEmpty(d)) continue;
                try
                {
                    string javaExe = Path.Combine(d, "java.exe");
                    if (!File.Exists(javaExe)) continue;
                    string parent = Path.GetDirectoryName(d);
                    if (!string.IsNullOrEmpty(parent))
                    {
                        string relVer = ReadJavaVersionFromReleaseFile(Path.Combine(parent, "release"));
                        if (IsJava21Version(relVer))
                        {
                            foundPath = javaExe;
                            foundVersion = relVer;
                            return true;
                        }
                    }
                    string procVer = ProbeJavaVersionProcess(javaExe);
                    if (IsJava21Version(procVer))
                    {
                        foundPath = javaExe;
                        foundVersion = procVer;
                        return true;
                    }
                }
                catch { }
            }

            return false;
        }

        private static void AddRuntimeSubdirs(List<string> list, string runtimeRoot)
        {
            try
            {
                if (!Directory.Exists(runtimeRoot)) return;
                list.Add(runtimeRoot);
                string[] lvl1 = Directory.GetDirectories(runtimeRoot);
                for (int i = 0; i < lvl1.Length; i++)
                {
                    list.Add(lvl1[i]);
                    string[] lvl2 = Directory.GetDirectories(lvl1[i]);
                    for (int j = 0; j < lvl2.Length; j++) list.Add(lvl2[j]);
                }
            }
            catch { }
        }

        private static string ReadJavaVersionFromReleaseFile(string releasePath)
        {
            try
            {
                if (!File.Exists(releasePath)) return null;
                string[] lines = File.ReadAllLines(releasePath);
                for (int i = 0; i < lines.Length; i++)
                {
                    if (lines[i].StartsWith("JAVA_VERSION=", StringComparison.OrdinalIgnoreCase))
                    {
                        return lines[i].Substring("JAVA_VERSION=".Length).Trim().Trim('"');
                    }
                }
            }
            catch { }
            return null;
        }

        private static string ProbeJavaVersionProcess(string javaExe)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = javaExe,
                    Arguments = "-version",
                    UseShellExecute = false,
                    RedirectStandardError = true,
                    RedirectStandardOutput = true,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psi))
                {
                    if (p == null) return null;
                    string err = p.StandardError.ReadToEnd();
                    if (!p.WaitForExit(2000))
                    {
                        try { p.Kill(); } catch { }
                        return null;
                    }
                    Match m = Regex.Match(err, "version\\s+\"([^\"]+)\"");
                    return m.Success ? m.Groups[1].Value : null;
                }
            }
            catch
            {
                return null;
            }
        }

        private static bool IsJava21Version(string version)
        {
            if (string.IsNullOrWhiteSpace(version)) return false;
            return version == "21" || version.StartsWith("21.", StringComparison.Ordinal);
        }
    }
}
