using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace CobbleVN.Installer
{
    internal static class Program
    {
        private const int AttachParentProcess = -1;

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AttachConsole(int dwProcessId);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static int Main(string[] args)
        {
            InstallEngine.EnsureTls12();
            string exePath = Application.ExecutablePath;

            if (args != null && args.Length > 0)
            {
                EnsureConsoleForCli();
                return RunCli(exePath, args);
            }

            try { SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm(exePath));
            return 0;
        }

        private static void EnsureConsoleForCli()
        {
            var utf8NoBom = new UTF8Encoding(false);
            try
            {
                if (!Console.IsOutputRedirected && !Console.IsErrorRedirected)
                {
                    AttachConsole(AttachParentProcess);
                }
            }
            catch { }

            try
            {
                if (Console.IsOutputRedirected)
                {
                    var stdout = new StreamWriter(Console.OpenStandardOutput(), utf8NoBom);
                    stdout.AutoFlush = true;
                    Console.SetOut(stdout);
                }
                else
                {
                    Console.OutputEncoding = utf8NoBom;
                }
            }
            catch { }

            try
            {
                if (Console.IsErrorRedirected)
                {
                    var stderr = new StreamWriter(Console.OpenStandardError(), utf8NoBom);
                    stderr.AutoFlush = true;
                    Console.SetError(stderr);
                }
            }
            catch { }
        }

        private static int RunCli(string exePath, string[] args)
        {
            bool showHelp = false;
            bool verifyPayload = false;
            bool silent = false;
            bool uninstall = false;
            bool offlineOnly = false;
            bool tlauncherMirror = false;
            bool noHdPacks = false;
            bool noShader = false;
            bool noServer = false;
            bool withDatapacks = false;
            string dir = SystemDetector.GetDefaultMinecraftDir();
            int ramGb = 4;
            string presetRaw = "smooth";
            string serverIp = null;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                switch (a.ToLowerInvariant())
                {
                    case "--help":
                    case "-h":
                    case "/?":
                        showHelp = true;
                        break;
                    case "--verify-payload":
                        verifyPayload = true;
                        break;
                    case "--silent":
                    case "-s":
                        silent = true;
                        break;
                    case "--uninstall":
                        uninstall = true;
                        break;
                    case "--offline-only":
                    case "-offline-only":
                        offlineOnly = true;
                        break;
                    case "--tlauncher-mirror":
                        tlauncherMirror = true;
                        break;
                    case "--no-hd-packs":
                        noHdPacks = true;
                        break;
                    case "--no-shader":
                        noShader = true;
                        break;
                    case "--no-server":
                        noServer = true;
                        break;
                    case "--with-datapacks":
                        withDatapacks = true;
                        break;
                    case "--dir":
                        if (i + 1 >= args.Length) { Console.Error.WriteLine("Thiếu giá trị cho --dir"); return 2; }
                        dir = args[++i];
                        break;
                    case "--ram":
                        if (i + 1 >= args.Length || !int.TryParse(args[++i], out ramGb) || ramGb < 2 || ramGb > 32)
                        {
                            Console.Error.WriteLine("Giá trị --ram không hợp lệ (2..32 GB).");
                            return 2;
                        }
                        break;
                    case "--preset":
                        if (i + 1 >= args.Length) { Console.Error.WriteLine("Thiếu giá trị cho --preset"); return 2; }
                        presetRaw = args[++i].ToLowerInvariant();
                        break;
                    case "--server-ip":
                        if (i + 1 >= args.Length) { Console.Error.WriteLine("Thiếu giá trị cho --server-ip"); return 2; }
                        serverIp = args[++i];
                        break;
                    default:
                        Console.Error.WriteLine("Tham số không hỗ trợ: " + a);
                        PrintHelp();
                        return 2;
                }
            }

            if (showHelp)
            {
                PrintHelp();
                return 0;
            }

            if (verifyPayload)
            {
                try
                {
                    using (var payload = PayloadReader.OpenAndVerify(exePath, true))
                    {
                        var outObj = new System.Collections.Generic.Dictionary<string, object>();
                        outObj["ok"] = true;
                        outObj["magic"] = "CVNPACK1";
                        outObj["payloadOffset"] = payload.PayloadOffset;
                        outObj["payloadLength"] = payload.PayloadLength;
                        outObj["payloadSha256"] = payload.PayloadSha256;
                        outObj["manifest"] = JsonUtil.ParseObject(payload.Manifest.RawJson);
                        Console.WriteLine(JsonUtil.SerializePretty(outObj));
                        return 0;
                    }
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("PAYLOAD_VERIFY_FAILED: " + ex.Message);
                    return 3;
                }
            }

            if (uninstall)
            {
                if (!silent)
                {
                    Console.Error.WriteLine("Dùng kèm --silent để gỡ cài đặt không hiện cửa sổ.");
                    return 2;
                }
                try
                {
                    InstallEngine.Uninstall(dir, msg => Console.WriteLine("[uninstall] " + msg));
                    Console.WriteLine("UNINSTALL_OK");
                    return 0;
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("UNINSTALL_FAILED: " + ex.Message);
                    return 1;
                }
            }

            if (silent)
            {
                InstallPreset preset;
                switch (presetRaw)
                {
                    case "full": preset = InstallPreset.Full; break;
                    case "smooth": preset = InstallPreset.Smooth; break;
                    case "lite": preset = InstallPreset.Lite; break;
                    default:
                        Console.Error.WriteLine("Giá trị --preset không hợp lệ (chọn: full | smooth | lite).");
                        return 2;
                }

                var options = new InstallOptions
                {
                    MinecraftDir = dir,
                    RamGb = ramGb,
                    Preset = preset,
                    LauncherMode = tlauncherMirror ? LauncherMode.TLauncherMirror : LauncherMode.AutoIsolated,
                    ServerIp = serverIp,
                    InstallHdResourcePacks = !noHdPacks && preset != InstallPreset.Lite,
                    InstallShaders = !noShader && preset == InstallPreset.Full,
                    AddServer = !noServer,
                    InstallDatapacks = withDatapacks,
                    OfflineOnly = offlineOnly
                };

                try
                {
                    InstallResult res = InstallEngine.InstallOrUpdate(
                        exePath,
                        options,
                        null,
                        msg => Console.WriteLine("[install] " + msg),
                        CancellationToken.None);

                    Console.WriteLine("INSTALL_OK versionId=" + res.VersionId +
                                      " extracted=" + res.ExtractedOffline +
                                      " downloaded=" + res.DownloadedOnline +
                                      " skipped=" + res.SkippedUpToDate +
                                      " offlineSkipped=" + res.SkippedOfflineOnly +
                                      " overrides=" + res.OverridesExtracted);
                    return 0;
                }
                catch (InvalidDataException ex)
                {
                    Console.Error.WriteLine("PAYLOAD_ERROR: " + ex.Message);
                    return 3;
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("INSTALL_FAILED: " + ex.Message);
                    return 1;
                }
            }

            PrintHelp();
            return 2;
        }

        private static void PrintHelp()
        {
            Console.WriteLine("CobbleVN · Vĩnh Hà — Trình cài đặt Windows (MC 1.21.1 · Fabric 0.20.1 · Cobblemon 1.8.4)");
            Console.WriteLine();
            Console.WriteLine("Cách dùng:");
            Console.WriteLine("  Chạy trực tiếp không tham số để mở giao diện cài đặt.");
            Console.WriteLine();
            Console.WriteLine("Tham số dòng lệnh (CLI):");
            Console.WriteLine("  --help                        Hiển thị hướng dẫn này");
            Console.WriteLine("  --verify-payload              Kiểm tra trailer CVNPACK1 + SHA-256 và in manifest JSON");
            Console.WriteLine("  --silent                      Cài đặt không hiện cửa sổ GUI");
            Console.WriteLine("  --uninstall --silent          Gỡ CobbleVN-1.21.1 và khôi phục bản sao lưu");
            Console.WriteLine("  --dir <path>                  Thư mục .minecraft đích (mặc định: %APPDATA%\\.minecraft)");
            Console.WriteLine("  --ram <gb>                    Dung lượng RAM cấp cho game (2..32, mặc định: 4)");
            Console.WriteLine("  --preset <full|smooth|lite>   Cấu hình đồ hoạ (mặc định: smooth)");
            Console.WriteLine("  --server-ip <host[:port]>     Địa chỉ máy chủ Multiplayer");
            Console.WriteLine("  --offline-only                Chỉ giải nén payload có sẵn, không tải từ Internet");
            Console.WriteLine("  --tlauncher-mirror            Đồng bộ sang .minecraft/mods (có sao lưu mod cũ)");
            Console.WriteLine("  --no-hd-packs                 Không cài 6 gói Resource Pack HD phụ");
            Console.WriteLine("  --no-shader                   Không cài / tắt shader");
            Console.WriteLine("  --no-server                   Không sửa servers.dat");
            Console.WriteLine("  --with-datapacks              Cài datapack offline (nếu có trong gói)");
        }
    }
}
