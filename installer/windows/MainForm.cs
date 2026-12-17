using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace CobbleVN.Installer
{
    internal enum LauncherPrimaryState
    {
        NotInstalled,
        UpdateAvailable,
        ReadyToPlay,
        Busy
    }

    internal enum IconGlyph
    {
        None,
        Download,
        Update,
        Play,
        Gear,
        Minimize,
        Close,
        Copy,
        Check,
        Discord,
        Globe,
        Spinner
    }

    /// <summary>
    /// Giao diện Game Launcher tràn viền (960x560) cho CobbleVN · Vĩnh Hà.
    /// Chỉ hiển thị các thành phần cốt lõi: nền đồ họa tràn viền, trạng thái server, IP copy nhanh,
    /// link Discord / Website, thanh tiến trình mượt và 1 nút hành động thông minh (CÀI ĐẶT / CẬP NHẬT / CHƠI NGAY).
    /// Toàn bộ tùy chọn kỹ thuật (.minecraft, RAM, đồ họa, sửa lỗi, gỡ cài đặt, log) được cất gọn trong nút bánh răng.
    /// </summary>
    internal sealed class MainForm : Form
    {
        private const int WinW = 960;
        private const int WinH = 560;
        private const int TopBarH = 54;
        private const int DockH = 104;
        private const int CornerR = 16;

        private const int WmNcLButtonDown = 0xA1;
        private const int HtCaption = 0x2;
        private const int DwmwaWindowCornerPreference = 33;
        private const int DwmwcpRound = 2;

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll")]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("gdi32.dll", SetLastError = true)]
        private static extern IntPtr CreateRoundRectRgn(int left, int top, int right, int bottom, int ellipseW, int ellipseH);

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        // Bảng màu studio (Navy Cosmic + Gold Amber + Cyan Sky + Emerald)
        private static readonly Color BgFallback = Color.FromArgb(8, 12, 26);
        private static readonly Color GoldLight = Color.FromArgb(253, 224, 71);
        private static readonly Color GoldMain = Color.FromArgb(245, 158, 11);
        private static readonly Color GoldInk = Color.FromArgb(12, 18, 34);
        private static readonly Color SkyLight = Color.FromArgb(56, 189, 248);
        private static readonly Color SkyDark = Color.FromArgb(2, 132, 199);
        private static readonly Color EmeraldLight = Color.FromArgb(16, 185, 129);
        private static readonly Color EmeraldDark = Color.FromArgb(5, 150, 105);
        private static readonly Color Blurple = Color.FromArgb(88, 101, 242);
        private static readonly Color TextPrimary = Color.FromArgb(248, 250, 252);
        private static readonly Color TextMuted = Color.FromArgb(203, 213, 225);
        private static readonly Color TextSub = Color.FromArgb(148, 163, 184);

        private readonly string _exePath;
        private PayloadManifest _manifest;
        private SystemInfoSnapshot _sysInfo;
        private Bitmap _heroBitmap;
        private Bitmap _renderedBgCache;

        // Cài đặt lưu gọn trong modal bánh răng (mặc định tự tối ưu theo máy)
        private string _minecraftDir;
        private int _ramGb = 4;
        private InstallPreset _preset = InstallPreset.Smooth;
        private LauncherMode _launcherMode = LauncherMode.AutoIsolated;
        private string _serverIp = "play.bowcobble.io.vn:25568";
        private string _discordUrl = "https://discord.gg/7fMQn84J6D";
        private string _websiteUrl = "https://bowcobble.io.vn";
        private string _updateApiUrl = string.Empty;
        private bool _installHdPacks = true;
        private bool _installShaders = false;
        private bool _addServer = true;
        private bool _installDatapacks = false;
        private bool _createDesktopShortcut = true;

        // Trạng thái Launcher
        private LauncherPrimaryState _state = LauncherPrimaryState.NotInstalled;
        private string _installedVersion = string.Empty;
        private string _remoteLatestVersion = string.Empty;
        private string _remoteDownloadUrl = string.Empty;
        private string _remoteExternalUrl = string.Empty;
        private string _remoteDownloadSha256 = string.Empty;
        private string _remoteRpSha256 = string.Empty;
        private bool _remoteDownloadSha256Invalid = false;
        private bool _remoteInstallerUpdateNeeded = false;
        private bool _remoteRpUpdateNeeded = false;
        private bool _payloadUpdateNeeded = false;
        private bool _isDownloadingUpdate = false;

        // Trạng thái server live ping
        private bool _serverOnlineKnown = false;
        private bool _serverOnline = false;
        private int _playersOnline = -1;
        private int _playersMax = -1;

        // Tiến trình & log (log ẩn trong modal Cài đặt)
        private int _progressPercent = 0;
        private string _statusTitle = "Chưa cài đặt";
        private string _statusSubtitle = "Tự động tối ưu theo cấu hình máy của bạn — chỉ 1 cú bấm.";
        private string _speedBadge = string.Empty;
        private readonly StringBuilder _logBuffer = new StringBuilder();
        private CancellationTokenSource _cts;
        private bool _ipCopiedFlash = false;
        private System.Windows.Forms.Timer _copyTimer;
        private System.Windows.Forms.Timer _animTimer;
        private readonly System.Windows.Forms.Timer _updateTimer = new System.Windows.Forms.Timer { Interval = 15 * 60 * 1000 };
        private float _shimmerPhase = 0f;

        // Vùng bấm vẽ trực tiếp (100% alpha mượt trên nền ảnh, không bị nền vuông đục của WinForms!)
        private Rectangle _rcClose;
        private Rectangle _rcMinimize;
        private Rectangle _rcSettings;
        private Rectangle _rcIpPill;
        private Rectangle _rcDiscord;
        private Rectangle _rcWebsite;
        private Rectangle _rcCheck;
        private int _checkSequence;
        private bool _checking;
        private bool _updatingPack;
        private bool _packChecked;
        private string _checkLabel = "Kiểm tra cập nhật";
        private Rectangle _rcPrimaryBtn;
        private Rectangle _rcCancelLink;
        private string _hoverId = string.Empty;
        private string _pressedId = string.Empty;

        private ToolTip _tooltip;
        private string _lastTipTarget = string.Empty;

        public MainForm(string exePath)
        {
            _exePath = exePath;
            _minecraftDir = SystemDetector.GetDefaultMinecraftDir();

            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(WinW, WinH);
            MinimumSize = new Size(WinW, WinH);
            MaximumSize = new Size(WinW, WinH);
            AutoScaleMode = AutoScaleMode.None;
            BackColor = BgFallback;
            DoubleBuffered = true;
            Text = "BowCobble VN Setup — TLauncher & Official";

            SetStyle(
                ControlStyles.AllPaintingInWmPaint |
                ControlStyles.UserPaint |
                ControlStyles.OptimizedDoubleBuffer |
                ControlStyles.ResizeRedraw,
                true);

            try { Icon = Icon.ExtractAssociatedIcon(_exePath); } catch { }

            _tooltip = new ToolTip
            {
                AutoPopDelay = 4000,
                InitialDelay = 300,
                ReshowDelay = 120
            };

            ComputeHitRects();
            LoadPayloadAndHero();
            LoadSystemAndPreferences();
            RefreshInstallState();

            _copyTimer = new System.Windows.Forms.Timer { Interval = 1800 };
            _copyTimer.Tick += delegate
            {
                _ipCopiedFlash = false;
                _copyTimer.Stop();
                Invalidate(_rcIpPill);
            };

            _animTimer = new System.Windows.Forms.Timer { Interval = 40 };
            _animTimer.Tick += delegate
            {
                _shimmerPhase += 0.045f;
                if (_shimmerPhase > 1.6f) _shimmerPhase = -0.4f;
                Invalidate(new Rectangle(0, WinH - DockH, WinW, DockH));
            };

            _updateTimer.Tick += delegate
            {
                if (!_checking && _cts == null && WindowState != FormWindowState.Minimized) StartBackgroundUpdateCheck();
            };
            Shown += delegate
            {
                _updateTimer.Start();
                ApplyRoundedWindowCorners();
                StartBackgroundServerPing();
                StartBackgroundUpdateCheck();
            };

            FormClosing += OnLauncherClosing;
        }

        private void ComputeHitRects()
        {
            _rcClose = new Rectangle(WinW - 44, 12, 30, 30);
            _rcMinimize = new Rectangle(WinW - 80, 12, 30, 30);
            _rcSettings = new Rectangle(WinW - 122, 12, 34, 30);

            int leftX = 48;
            _rcIpPill = new Rectangle(leftX, 314, 332, 46);
            _rcDiscord = new Rectangle(leftX, 374, 159, 42);
            _rcWebsite = new Rectangle(leftX + 173, 374, 159, 42);
            _rcCheck = new Rectangle(leftX + 346, 374, 204, 42);

            _rcPrimaryBtn = new Rectangle(WinW - 48 - 266, WinH - DockH + 22, 266, 60);
            _rcCancelLink = new Rectangle(WinW - 48 - 266 - 68, WinH - DockH + 40, 56, 24);
        }

        private void ApplyRoundedWindowCorners()
        {
            try
            {
                int pref = DwmwcpRound;
                int hr = DwmSetWindowAttribute(Handle, DwmwaWindowCornerPreference, ref pref, sizeof(int));
                if (hr != 0)
                {
                    IntPtr rgn = CreateRoundRectRgn(0, 0, Width + 1, Height + 1, CornerR * 2, CornerR * 2);
                    if (rgn != IntPtr.Zero)
                    {
                        Region = Region.FromHrgn(rgn);
                    }
                }
            }
            catch
            {
                try
                {
                    IntPtr rgn = CreateRoundRectRgn(0, 0, Width + 1, Height + 1, CornerR * 2, CornerR * 2);
                    if (rgn != IntPtr.Zero) Region = Region.FromHrgn(rgn);
                }
                catch { }
            }
        }

        private void LoadPayloadAndHero()
        {
            try
            {
                using (var reader = PayloadReader.OpenAndVerify(_exePath, false))
                {
                    _manifest = reader.Manifest;
                    if (!string.IsNullOrWhiteSpace(_manifest.ServerIp)) _serverIp = _manifest.ServerIp.Trim();
                    if (!string.IsNullOrWhiteSpace(_manifest.DiscordUrl)) _discordUrl = _manifest.DiscordUrl.Trim();
                    if (!string.IsNullOrWhiteSpace(_manifest.WebsiteUrl)) _websiteUrl = _manifest.WebsiteUrl.Trim();
                    if (!string.IsNullOrWhiteSpace(_manifest.UpdateApiUrl)) _updateApiUrl = _manifest.UpdateApiUrl.Trim();

                    string heroEntryName = string.IsNullOrWhiteSpace(_manifest.HeroBgEntry) ? "ui/hero-bg.jpg" : _manifest.HeroBgEntry;
                    ZipArchiveEntry imgEntry = reader.Archive.GetEntry(heroEntryName);
                    if (imgEntry != null)
                    {
                        using (var s = imgEntry.Open())
                        using (var ms = new MemoryStream())
                        {
                            s.CopyTo(ms);
                            ms.Position = 0;
                            using (var tmp = Image.FromStream(ms))
                            {
                                _heroBitmap = new Bitmap(tmp);
                            }
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                AppendLog("[warn] Không đọc được payload: " + ex.Message);
            }
            BuildStaticBackgroundCache();
        }

        private void BuildStaticBackgroundCache()
        {
            if (_renderedBgCache != null) { _renderedBgCache.Dispose(); _renderedBgCache = null; }
            var bmp = new Bitmap(WinW, WinH, PixelFormat.Format32bppPArgb);
            using (var g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.Clear(BgFallback);

                if (_heroBitmap != null)
                {
                    // Aspect-fill ưu tiên dịch nhẹ sang phải để lộ đền bay, hoa anh đào & rồng băng rõ nét
                    float scaleX = (float)WinW / _heroBitmap.Width;
                    float scaleY = (float)WinH / _heroBitmap.Height;
                    float scale = Math.Max(scaleX, scaleY);
                    float drawW = _heroBitmap.Width * scale;
                    float drawH = _heroBitmap.Height * scale;
                    float dx = (WinW - drawW) * 0.72f;
                    float dy = (WinH - drawH) * 0.42f;
                    g.DrawImage(_heroBitmap, dx, dy, drawW, drawH);
                }
                else
                {
                    using (var grad = new LinearGradientBrush(
                        new Rectangle(0, 0, WinW, WinH),
                        Color.FromArgb(14, 23, 54),
                        Color.FromArgb(6, 10, 24),
                        35f))
                    {
                        g.FillRectangle(grad, 0, 0, WinW, WinH);
                    }
                }

                // Lớp phủ gradient trái -> phải giúp chữ sắc nét mà bên phải vẫn lung linh
                using (var leftScrim = new LinearGradientBrush(
                    new Rectangle(0, 0, 620, WinH),
                    Color.FromArgb(228, 7, 11, 24),
                    Color.FromArgb(0, 7, 11, 24),
                    LinearGradientMode.Horizontal))
                {
                    var cb = new ColorBlend(4);
                    cb.Colors = new[]
                    {
                        Color.FromArgb(232, 6, 10, 22),
                        Color.FromArgb(196, 8, 13, 28),
                        Color.FromArgb(95, 8, 13, 28),
                        Color.FromArgb(0, 8, 13, 28)
                    };
                    cb.Positions = new[] { 0f, 0.42f, 0.72f, 1f };
                    leftScrim.InterpolationColors = cb;
                    g.FillRectangle(leftScrim, 0, 0, 620, WinH);
                }

                // Thanh kính mờ phía trên (Top Bar)
                using (var topBrush = new LinearGradientBrush(
                    new Rectangle(0, 0, WinW, TopBarH + 14),
                    Color.FromArgb(175, 6, 10, 22),
                    Color.FromArgb(0, 6, 10, 22),
                    LinearGradientMode.Vertical))
                {
                    g.FillRectangle(topBrush, 0, 0, WinW, TopBarH + 14);
                }
                using (var topLine = new Pen(Color.FromArgb(36, 255, 255, 255), 1f))
                {
                    g.DrawLine(topLine, 0, TopBarH, WinW, TopBarH);
                }

                // Lớp chuyển tiếp mềm phía trên Dock đáy
                using (var fade = new LinearGradientBrush(
                    new Rectangle(0, WinH - DockH - 52, WinW, 52),
                    Color.FromArgb(0, 6, 10, 22),
                    Color.FromArgb(215, 6, 10, 22),
                    LinearGradientMode.Vertical))
                {
                    g.FillRectangle(fade, 0, WinH - DockH - 52, WinW, 52);
                }

                // Dock kính tối phía dưới
                using (var dockBrush = new SolidBrush(Color.FromArgb(232, 7, 11, 24)))
                {
                    g.FillRectangle(dockBrush, 0, WinH - DockH, WinW, DockH);
                }
                using (var dockRim = new LinearGradientBrush(
                    new Rectangle(0, WinH - DockH, WinW, 1),
                    Color.FromArgb(22, 56, 189, 248),
                    Color.FromArgb(90, 250, 204, 21),
                    LinearGradientMode.Horizontal))
                using (var rimPen = new Pen(dockRim, 1.2f))
                {
                    g.DrawLine(rimPen, 0, WinH - DockH, WinW, WinH - DockH);
                }

                // Điểm sáng cực quang tinh tế góc trái dưới tiêu đề
                using (var glowPath = new GraphicsPath())
                {
                    glowPath.AddEllipse(-60, 120, 360, 280);
                    using (var pgb = new PathGradientBrush(glowPath))
                    {
                        pgb.CenterColor = Color.FromArgb(30, 56, 189, 248);
                        pgb.SurroundColors = new[] { Color.FromArgb(0, 56, 189, 248) };
                        g.FillPath(pgb, glowPath);
                    }
                }

                // Viền khung ngoài mảnh tinh tế
                using (var borderPen = new Pen(Color.FromArgb(52, 186, 230, 253), 1f))
                {
                    g.DrawRectangle(borderPen, 0, 0, WinW - 1, WinH - 1);
                }
            }
            _renderedBgCache = bmp;
        }

        private void LoadSystemAndPreferences()
        {
            _sysInfo = SystemDetector.Inspect(_minecraftDir);
            _ramGb = SystemDetector.RecommendRamGb(_sysInfo.TotalRamGb);

            // TLauncher bỏ qua gameDir riêng trong TLauncherProfiles.json -> mặc định bật TLauncherMirror
            // (vẫn cài bản tách trong versions\CobbleVN-1.21.1 cho Official Launcher + tự sao lưu mod cũ an toàn!)
            _launcherMode = _sysInfo.HasTLauncher ? LauncherMode.TLauncherMirror : LauncherMode.AutoIsolated;

            // Tự chọn cấu hình đồ họa hợp lý theo RAM máy (người chơi không phải bận tâm)
            if (_sysInfo.TotalRamGb > 0 && _sysInfo.TotalRamGb < 7.5)
            {
                _preset = InstallPreset.Lite;
                _installHdPacks = false;
                _installShaders = false;
                _ramGb = 3;
            }
            else
            {
                _preset = InstallPreset.Smooth;
                _installHdPacks = true;
                _installShaders = false;
                _ramGb = _sysInfo.TotalRamGb >= 15.0 ? 4 : _ramGb;
            }

            // Nếu đã từng cài trước đó, đọc lại cấu hình người chơi đã lưu
            try
            {
                string verId = _manifest != null && !string.IsNullOrWhiteSpace(_manifest.VersionId)
                    ? _manifest.VersionId
                    : InstallEngine.DefaultVersionId;
                string managedPath = Path.Combine(_minecraftDir, "versions", verId, InstallEngine.ManagedFileName);
                if (File.Exists(managedPath))
                {
                    var doc = JsonUtil.ParseObject(File.ReadAllText(managedPath, Encoding.UTF8));
                    int savedRam = JsonUtil.GetInt(doc, "ramGb", _ramGb);
                    if (savedRam >= 2 && savedRam <= 16) _ramGb = savedRam;
                    string savedPreset = JsonUtil.GetString(doc, "preset", string.Empty).ToLowerInvariant();
                    if (savedPreset == "full")
                    {
                        _preset = InstallPreset.Full;
                        _installHdPacks = true;
                        _installShaders = true;
                    }
                    else if (savedPreset == "lite")
                    {
                        _preset = InstallPreset.Lite;
                        _installHdPacks = false;
                        _installShaders = false;
                    }
                    else if (savedPreset == "smooth")
                    {
                        _preset = InstallPreset.Smooth;
                        _installHdPacks = true;
                        _installShaders = false;
                    }
                    string savedIp = JsonUtil.GetString(doc, "serverIp", string.Empty);
                    if (!string.IsNullOrWhiteSpace(savedIp) &&
                        !string.Equals(savedIp.Trim(), "play.bowcobble.io.vn", StringComparison.OrdinalIgnoreCase) &&
                        !string.Equals(savedIp.Trim(), "play.bowcobble.io.vn:25565", StringComparison.OrdinalIgnoreCase) &&
                        !string.Equals(savedIp.Trim(), "play.cobblevn.vn", StringComparison.OrdinalIgnoreCase) &&
                        !string.Equals(savedIp.Trim(), "play.cobblevn.vn:25565", StringComparison.OrdinalIgnoreCase))
                        _serverIp = savedIp.Trim();
                    string savedVer = JsonUtil.GetString(doc, "version", string.Empty);
                    string savedMode = JsonUtil.GetString(doc, "launcherMode", string.Empty);
                    if (savedMode.IndexOf("Mirror", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        _launcherMode = LauncherMode.TLauncherMirror;
                    }
                    else if (!string.IsNullOrWhiteSpace(savedMode))
                    {
                        // Nâng cấp tự động từ bản < 0.5.2 (trước đây mặc định AutoIsolated làm TLauncher đọc nhầm mod cũ)
                        bool legacyPre052 = string.IsNullOrWhiteSpace(savedVer) || CompareSemver(savedVer, "0.5.2") < 0;
                        if (_sysInfo.HasTLauncher && legacyPre052)
                        {
                            _launcherMode = LauncherMode.TLauncherMirror;
                        }
                        else
                        {
                            _launcherMode = LauncherMode.AutoIsolated;
                        }
                    }
                }
            }
            catch { }
        }

        private void RefreshInstallState()
        {
            if (_cts != null) return; // Đang cài đặt

            string verId = _manifest != null && !string.IsNullOrWhiteSpace(_manifest.VersionId)
                ? _manifest.VersionId
                : InstallEngine.DefaultVersionId;
            string bundledVer = _manifest != null && !string.IsNullOrWhiteSpace(_manifest.Version)
                ? _manifest.Version
                : "0.5.2";

            string gameDir = Path.Combine(_minecraftDir, "versions", verId);
            string verJson = Path.Combine(gameDir, verId + ".json");
            string rpFile = Path.Combine(gameDir, "resourcepacks", InstallEngine.CobbleVnResourcePackFile);
            string managedPath = Path.Combine(gameDir, InstallEngine.ManagedFileName);

            _installedVersion = string.Empty;
            _payloadUpdateNeeded = false;

            if (!File.Exists(verJson) || !File.Exists(rpFile) || !File.Exists(managedPath))
            {
                if (_remoteInstallerUpdateNeeded)
                {
                    _state = LauncherPrimaryState.UpdateAvailable;
                    _statusTitle = "Đã có phiên bản mới v" + _remoteLatestVersion;
                    _statusSubtitle = "Bấm Cập nhật để dùng bộ cài mới nhất.";
                    Invalidate();
                    return;
                }
                _state = LauncherPrimaryState.NotInstalled;
                _statusTitle = "Chưa cài đặt gói BowCobble VN";
                string modeTag = (_manifest != null && string.Equals(_manifest.Mode, "offline", StringComparison.OrdinalIgnoreCase))
                    ? "Bản Offline (cài ngay không cần mạng)"
                    : "Bản Thông minh (tự tải " + (_manifest != null ? _manifest.TotalMrpackFiles : 119) + " gói)";
                _statusSubtitle = modeTag + "  •  Tự tối ưu " + _ramGb + " GB RAM";
                _speedBadge = string.Empty;
                Invalidate();
                return;
            }

            try
            {
                var doc = JsonUtil.ParseObject(File.ReadAllText(managedPath, Encoding.UTF8));
                _installedVersion = JsonUtil.GetString(doc, "version", "0.0.0");

                // Kiểm tra bản .exe đang mở có mới hơn bản đã cài trên máy hay không
                if (CompareSemver(bundledVer, _installedVersion) > 0)
                {
                    _payloadUpdateNeeded = true;
                }
                else if (CompareSemver(bundledVer, _installedVersion) == 0 && _manifest != null && !string.IsNullOrWhiteSpace(_manifest.CobbleVnResourcePackSha1))
                {
                    // Kiểm tra nhanh SHA-1 gói Resource Pack trong managed để nhận ra hotfix cùng số phiên bản
                    object filesObj;
                    if (doc.TryGetValue("files", out filesObj))
                    {
                        var filesMap = filesObj as IDictionary<string, object>;
                        if (filesMap != null)
                        {
                            object rpMeta;
                            string rpKey = "resourcepacks/" + InstallEngine.CobbleVnResourcePackFile;
                            if (filesMap.TryGetValue(rpKey, out rpMeta))
                            {
                                var rpDict = rpMeta as IDictionary<string, object>;
                                string prevSha1 = rpDict != null ? JsonUtil.GetString(rpDict, "sha1", string.Empty) : string.Empty;
                                if (!_packChecked && !string.IsNullOrEmpty(prevSha1) && JsonUtil.GetString(rpDict, "source", "") != "launcher" &&
                                    !string.Equals(prevSha1, _manifest.CobbleVnResourcePackSha1, StringComparison.OrdinalIgnoreCase))
                                {
                                    _payloadUpdateNeeded = true;
                                }
                            }
                            else if (_manifest.TotalMrpackFiles > 0 && filesMap.Count < _manifest.TotalMrpackFiles - 10)
                            {
                                _payloadUpdateNeeded = true;
                            }
                        }
                    }
                }
            }
            catch
            {
                _payloadUpdateNeeded = true;
            }

            if (_remoteInstallerUpdateNeeded)
            {
                _state = LauncherPrimaryState.UpdateAvailable;
                _statusTitle = "Đã có phiên bản mới v" + _remoteLatestVersion;
                _statusSubtitle = "Hiện tại: v" + (string.IsNullOrEmpty(_installedVersion) ? bundledVer : _installedVersion) +
                                  "  •  Bấm Cập nhật để tải & chạy bản mới nhất.";
            }
            else if (_payloadUpdateNeeded)
            {
                _state = LauncherPrimaryState.UpdateAvailable;
                _statusTitle = "Có bản cập nhật mới v" + bundledVer;
                _statusSubtitle = "Đã cài: v" + _installedVersion + "  •  Đồng bộ mod mới & tự dọn mod cũ.";
            }
            else if (_remoteRpUpdateNeeded)
            {
                _state = LauncherPrimaryState.UpdateAvailable;
                _statusTitle = "Có bản cập nhật Resource Pack mới";
                _statusSubtitle = "Gói giao diện BowCobble VN đã có bản vá mới  •  Bấm Cập nhật để đồng bộ.";
            }
            else
            {
                _state = LauncherPrimaryState.ReadyToPlay;
                _statusTitle = "Đã sẵn sàng  •  v" + (string.IsNullOrEmpty(_installedVersion) ? bundledVer : _installedVersion);
                string launcherHint = DetectInstalledLauncherLabel();
                _statusSubtitle = "Nhấn Chơi ngay để mở " + launcherHint + " (hồ sơ BowCobble VN).";
            }
            _speedBadge = string.Empty;
            Invalidate();
        }

        private string DetectInstalledLauncherLabel()
        {
            if (_sysInfo != null)
            {
                if (_sysInfo.HasOfficialLauncher && _sysInfo.HasTLauncher) return "Minecraft Launcher";
                if (_sysInfo.HasOfficialLauncher) return "Minecraft Launcher";
                if (_sysInfo.HasTLauncher) return "TLauncher";
            }
            return "Minecraft";
        }

        private static int CompareSemver(string a, string b)
        {
            int[] pa = ParseSemver(a);
            int[] pb = ParseSemver(b);
            for (int i = 0; i < 3; i++)
            {
                if (pa[i] != pb[i]) return pa[i] > pb[i] ? 1 : -1;
            }
            return 0;
        }

        private static int[] ParseSemver(string raw)
        {
            int[] parts = new[] { 0, 0, 0 };
            if (string.IsNullOrWhiteSpace(raw)) return parts;
            string clean = raw.Trim();
            if (clean.StartsWith("v", StringComparison.OrdinalIgnoreCase)) clean = clean.Substring(1);
            int dash = clean.IndexOf('-');
            if (dash >= 0) clean = clean.Substring(0, dash);
            string[] segs = clean.Split('.');
            for (int i = 0; i < 3 && i < segs.Length; i++)
            {
                int val;
                if (int.TryParse(segs[i], out val)) parts[i] = val;
            }
            return parts;
        }

        // ==================== PING SERVER LIVE (MINECRAFT SLP) ====================

        private void StartBackgroundServerPing()
        {
            string target = _serverIp;
            if (string.IsNullOrWhiteSpace(target)) return;

            Task.Run(delegate
            {
                string host = target.Trim();
                int port = 25565;
                int colon = host.LastIndexOf(':');
                if (colon > 0 && colon < host.Length - 1)
                {
                    int p;
                    if (int.TryParse(host.Substring(colon + 1), out p) && p > 0 && p <= 65535)
                    {
                        port = p;
                        host = host.Substring(0, colon);
                    }
                }

                int online = -1;
                int max = -1;
                bool ok = TryMinecraftStatusPing(host, port, out online, out max);
                try
                {
                    if (!IsDisposed && IsHandleCreated)
                    {
                        BeginInvoke((Action)delegate
                        {
                            _serverOnlineKnown = true;
                            _serverOnline = ok;
                            _playersOnline = online;
                            _playersMax = max;
                            Invalidate(new Rectangle(40, 82, 420, 42));
                        });
                    }
                }
                catch { }
            });
        }

        private static bool TryMinecraftStatusPing(string host, int port, out int online, out int max)
        {
            online = -1;
            max = -1;
            try
            {
                using (var tcp = new TcpClient())
                {
                    IAsyncResult ar = tcp.BeginConnect(host, port, null, null);
                    if (!ar.AsyncWaitHandle.WaitOne(2200, false)) return false;
                    tcp.EndConnect(ar);
                    tcp.ReceiveTimeout = 2200;
                    tcp.SendTimeout = 2200;

                    using (var ns = tcp.GetStream())
                    {
                        // Handshake packet (id=0x00, protocol=767 cho 1.21.1, nextState=1 status)
                        using (var hs = new MemoryStream())
                        {
                            WriteVarInt(hs, 0x00);
                            WriteVarInt(hs, 767);
                            byte[] hostBytes = Encoding.UTF8.GetBytes(host);
                            WriteVarInt(hs, hostBytes.Length);
                            hs.Write(hostBytes, 0, hostBytes.Length);
                            hs.WriteByte((byte)((port >> 8) & 0xFF));
                            hs.WriteByte((byte)(port & 0xFF));
                            WriteVarInt(hs, 1);
                            WriteFramedPacket(ns, hs.ToArray());
                        }
                        // Status Request (id=0x00)
                        WriteFramedPacket(ns, new byte[] { 0x00 });

                        int pktLen = ReadVarInt(ns);
                        if (pktLen <= 0 || pktLen > 65536) return true;
                        int pktId = ReadVarInt(ns);
                        if (pktId != 0x00) return true;
                        int strLen = ReadVarInt(ns);
                        if (strLen <= 0 || strLen > 65536) return true;

                        byte[] jsonBuf = new byte[strLen];
                        int got = 0;
                        while (got < strLen)
                        {
                            int r = ns.Read(jsonBuf, got, strLen - got);
                            if (r <= 0) break;
                            got += r;
                        }
                        if (got == strLen)
                        {
                            string json = Encoding.UTF8.GetString(jsonBuf);
                            var root = JsonUtil.ParseObject(json);
                            object playersObj;
                            if (root.TryGetValue("players", out playersObj))
                            {
                                var pm = playersObj as IDictionary<string, object>;
                                if (pm != null)
                                {
                                    online = JsonUtil.GetInt(pm, "online", -1);
                                    max = JsonUtil.GetInt(pm, "max", -1);
                                }
                            }
                        }
                        return true;
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        private static void WriteFramedPacket(Stream s, byte[] payload)
        {
            using (var frame = new MemoryStream())
            {
                WriteVarInt(frame, payload.Length);
                frame.Write(payload, 0, payload.Length);
                byte[] b = frame.ToArray();
                s.Write(b, 0, b.Length);
                s.Flush();
            }
        }

        private static void WriteVarInt(Stream s, int value)
        {
            uint u = (uint)value;
            while (true)
            {
                if ((u & ~0x7Fu) == 0)
                {
                    s.WriteByte((byte)u);
                    return;
                }
                s.WriteByte((byte)((u & 0x7Fu) | 0x80u));
                u >>= 7;
            }
        }

        private static int ReadVarInt(Stream s)
        {
            int numRead = 0;
            int result = 0;
            byte read;
            do
            {
                int b = s.ReadByte();
                if (b < 0) return -1;
                read = (byte)b;
                int value = (read & 0x7F);
                result |= (value << (7 * numRead));
                numRead++;
                if (numRead > 5) return -1;
            } while ((read & 0x80) != 0);
            return result;
        }

        // ==================== KIỂM TRA CẬP NHẬT ONLINE (AN TOÀN, KHÔNG CHẶN UI) ====================

        private const int MaxUpdateRedirects = 3;
        private const int MaxUpdateApiBodyBytes = 512 * 1024;
        private const long MinInstallerDownloadBytes = 65536;
        private const long MaxInstallerDownloadBytes = 2L * 1024 * 1024 * 1024;

        private void StartBackgroundUpdateCheck()
        {
            string updateApiUrl = _updateApiUrl;
            if (string.IsNullOrWhiteSpace(updateApiUrl)) return;
            Uri apiUri;
            if (!SafePaths.TryParseSafeHttpsUri(updateApiUrl, out apiUri)) return;

            PayloadManifest manifestSnapshot = _manifest;
            string websiteUrl = _websiteUrl;
            string mcDir = _minecraftDir;
            string currentVer = manifestSnapshot != null && !string.IsNullOrWhiteSpace(manifestSnapshot.Version)
                ? manifestSnapshot.Version.Trim()
                : "0.5.2";
            string versionId = manifestSnapshot != null && !string.IsNullOrWhiteSpace(manifestSnapshot.VersionId)
                ? manifestSnapshot.VersionId.Trim()
                : InstallEngine.DefaultVersionId;
            // Bản offline trên portal chỉ công bố metadata. Dùng kênh công khai khi cập nhật qua mạng.
            const string expectedArtifactKey = "windows-installer";
            if (_cts != null) return;
            int sequence = ++_checkSequence;
            _checking = true;
            Invalidate(_rcCheck);
            string installed = _installedVersion;

            Task.Run(delegate
            {
                bool responseQueued = false;
                try
                {
                    Uri finalApiUri;
                    HttpWebRequest activeReq;
                    using (HttpWebResponse resp = OpenHttpsWithSafeRedirects(
                        apiUri,
                        4500,
                        4500,
                        "CobbleVN-Launcher/" + currentVer,
                        MaxUpdateRedirects,
                        delegate(Uri nextUri) { return SafePaths.IsSameHostOrWwwSibling(apiUri.Host, nextUri.Host); },
                        CancellationToken.None,
                        out finalApiUri,
                        out activeReq))
                    {
                        if (resp == null || (int)resp.StatusCode != 200) return;
                        string body = ReadUtf8BodyBounded(resp.GetResponseStream(), MaxUpdateApiBodyBytes);
                        if (string.IsNullOrWhiteSpace(body)) return;

                        var doc = JsonUtil.ParseObject(body);
                        object artObj;
                        if (!doc.TryGetValue("artifacts", out artObj)) return;
                        var list = artObj as System.Collections.IList;
                        if (list == null) return;

                        IDictionary<string, object> matchedInstaller = null;
                        string matchedInstallerVer = string.Empty;
                        string remoteRpSha256 = string.Empty;

                        for (int i = 0; i < list.Count; i++)
                        {
                            var item = list[i] as IDictionary<string, object>;
                            if (item == null) continue;

                            object availObj;
                            if (!item.TryGetValue("available", out availObj) || !(availObj is bool) || !(bool)availObj)
                            {
                                continue;
                            }

                            string key = JsonUtil.GetString(item, "key", string.Empty).Trim();
                            if (string.Equals(key, expectedArtifactKey, StringComparison.Ordinal))
                            {
                                string ver = JsonUtil.GetString(item, "version", string.Empty).Trim();
                                if (matchedInstaller == null ||
                                    (!string.IsNullOrWhiteSpace(ver) &&
                                     (string.IsNullOrWhiteSpace(matchedInstallerVer) || CompareSemver(ver, matchedInstallerVer) > 0)))
                                {
                                    matchedInstaller = item;
                                    matchedInstallerVer = ver;
                                }
                            }
                            else if (string.Equals(key, "resourcepack", StringComparison.Ordinal))
                            {
                                string rpHash = JsonUtil.GetString(item, "sha256", string.Empty).Trim();
                                if (SafePaths.IsValidSha256Hex(rpHash))
                                {
                                    remoteRpSha256 = rpHash.ToLowerInvariant();
                                }
                            }
                        }

                        bool installerUpdateNeeded = matchedInstaller != null &&
                            !string.IsNullOrWhiteSpace(matchedInstallerVer) &&
                            CompareSemver(matchedInstallerVer, currentVer) > 0 &&
                            (string.IsNullOrEmpty(installed) || CompareSemver(matchedInstallerVer, installed) > 0);
                        if (matchedInstaller == null && string.IsNullOrEmpty(remoteRpSha256)) return;
                        bool rpUpdateNeeded = PackUpdate.Needed(mcDir, versionId, remoteRpSha256);

                        string resolvedDlUrl = string.Empty;
                        string resolvedExtUrl = string.Empty;
                        string resolvedSha256 = string.Empty;
                        bool sha256Invalid = false;

                        if (matchedInstaller != null)
                        {
                            string rawDownloadUrl = JsonUtil.GetString(matchedInstaller, "downloadUrl", string.Empty).Trim();
                            string rawExternalUrl = JsonUtil.GetString(matchedInstaller, "externalUrl", string.Empty).Trim();
                            string rawSha256 = JsonUtil.GetString(matchedInstaller, "sha256", string.Empty).Trim();

                            if (!string.IsNullOrEmpty(rawSha256))
                            {
                                if (SafePaths.IsValidSha256Hex(rawSha256))
                                {
                                    resolvedSha256 = rawSha256.ToLowerInvariant();
                                }
                                else
                                {
                                    sha256Invalid = true;
                                }
                            }

                            Uri websiteBaseUri;
                            if (!SafePaths.TryParseSafeHttpsUri(websiteUrl, out websiteBaseUri))
                            {
                                websiteBaseUri = new Uri(finalApiUri.GetLeftPart(UriPartial.Authority));
                            }

                            if (!string.IsNullOrEmpty(rawExternalUrl))
                            {
                                Uri extUri;
                                if (TryResolveTrustedInstallerUri(rawExternalUrl, websiteBaseUri, finalApiUri, false, out extUri))
                                {
                                    resolvedExtUrl = extUri.AbsoluteUri;
                                    resolvedDlUrl = extUri.AbsoluteUri;
                                }
                            }
                            else if (!string.IsNullOrEmpty(rawDownloadUrl))
                            {
                                Uri dlUri;
                                if (TryResolveTrustedInstallerUri(rawDownloadUrl, websiteBaseUri, finalApiUri, true, out dlUri))
                                {
                                    resolvedDlUrl = dlUri.AbsoluteUri;
                                }
                            }
                        }

                        if (!IsDisposed && IsHandleCreated)
                        {
                            BeginInvoke((Action)delegate
                            {
                                if (sequence != _checkSequence) return;
                                _checking = false;
                                Invalidate(_rcCheck);
                                if (_cts != null || !string.Equals(_minecraftDir, mcDir, StringComparison.OrdinalIgnoreCase)) return;
                                _remoteInstallerUpdateNeeded = installerUpdateNeeded;
                                _packChecked = SafePaths.IsValidSha256Hex(remoteRpSha256);
                                _remoteRpUpdateNeeded = rpUpdateNeeded;
                                _remoteRpSha256 = rpUpdateNeeded ? remoteRpSha256 : string.Empty;
                                _remoteLatestVersion = installerUpdateNeeded
                                    ? matchedInstallerVer
                                    : (!string.IsNullOrWhiteSpace(matchedInstallerVer) ? matchedInstallerVer : currentVer);
                                _remoteDownloadUrl = resolvedDlUrl;
                                _remoteExternalUrl = resolvedExtUrl;
                                _remoteDownloadSha256 = resolvedSha256;
                                _remoteDownloadSha256Invalid = sha256Invalid;
                                RefreshInstallState();
                                _checkLabel = "Kiểm tra cập nhật";
                                if (_state == LauncherPrimaryState.ReadyToPlay && _packChecked && matchedInstaller != null)
                                    _statusSubtitle = "Đã kiểm tra lúc " + DateTime.Now.ToString("HH:mm") + "  •  Nhấn Chơi ngay để mở " + DetectInstalledLauncherLabel() + ".";
                            });
                            responseQueued = true;
                        }
                    }
                }
                catch (Exception ex) { AppendLog("[update] " + ex.Message); }
                finally
                {
                    if (!responseQueued && !IsDisposed && IsHandleCreated)
                    {
                        try { BeginInvoke((Action)delegate {
                            if (sequence != _checkSequence) return;
                            _checking = false;
                            RefreshInstallState();
                            _checkLabel = "Lỗi kết nối · Thử lại";
                            Invalidate(_rcCheck);
                        }); } catch (InvalidOperationException) { }
                    }
                }
            });
        }

        private static bool IsRedirectStatusCode(int statusCode)
        {
            return statusCode == 301 || statusCode == 302 || statusCode == 307 || statusCode == 308;
        }

        private static HttpWebResponse OpenHttpsWithSafeRedirects(
            Uri startUri,
            int timeoutMs,
            int readWriteTimeoutMs,
            string userAgent,
            int maxRedirects,
            Func<Uri, bool> isAllowedRedirect,
            CancellationToken ct,
            out Uri finalUri,
            out HttpWebRequest activeRequest)
        {
            finalUri = startUri;
            activeRequest = null;

            if (!SafePaths.IsSafeHttpsUri(startUri))
            {
                throw new System.Security.SecurityException("URL không phải HTTPS công khai an toàn.");
            }

            Uri currentUri = startUri;
            for (int hop = 0; hop <= maxRedirects; hop++)
            {
                ct.ThrowIfCancellationRequested();
                if (!SafePaths.IsSafeHttpsUri(currentUri))
                {
                    throw new System.Security.SecurityException("Chặn chuyển hướng không phải HTTPS an toàn.");
                }
                if (hop > 0 && isAllowedRedirect != null && !isAllowedRedirect(currentUri))
                {
                    throw new System.Security.SecurityException("Chặn chuyển hướng sang tên miền không được tin cậy: " + currentUri.Host);
                }

                var req = (HttpWebRequest)WebRequest.Create(currentUri);
                req.Method = "GET";
                req.AllowAutoRedirect = false;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = readWriteTimeoutMs;
                req.UserAgent = userAgent;

                HttpWebResponse resp = null;
                using (ct.Register(delegate { try { req.Abort(); } catch { } }))
                {
                    try
                    {
                        resp = (HttpWebResponse)req.GetResponse();
                    }
                    catch (WebException wex)
                    {
                        if (ct.IsCancellationRequested)
                        {
                            if (wex.Response != null) { try { wex.Response.Close(); } catch { } }
                            throw new OperationCanceledException(ct);
                        }
                        var errResp = wex.Response as HttpWebResponse;
                        if (errResp != null && IsRedirectStatusCode((int)errResp.StatusCode))
                        {
                            // .NET Framework 4.x may surface HTTP 308 as WebException
                            resp = errResp;
                        }
                        else
                        {
                            if (errResp != null) errResp.Dispose();
                            throw;
                        }
                    }
                }

                int code = (int)resp.StatusCode;
                if (IsRedirectStatusCode(code))
                {
                    string location = resp.Headers["Location"];
                    resp.Dispose();
                    if (hop >= maxRedirects)
                    {
                        throw new WebException("Quá số lần chuyển hướng HTTPS cho phép (tối đa " + maxRedirects + ").");
                    }
                    if (string.IsNullOrWhiteSpace(location))
                    {
                        throw new WebException("Phản hồi chuyển hướng HTTP " + code + " thiếu địa chỉ Location.");
                    }
                    string trimmedLoc = location.Trim();
                    for (int c = 0; c < trimmedLoc.Length; c++)
                    {
                        if (trimmedLoc[c] <= 32)
                        {
                            throw new System.Security.SecurityException("Header Location chứa ký tự không hợp lệ.");
                        }
                    }
                    Uri nextUri;
                    if (!Uri.TryCreate(currentUri, trimmedLoc, out nextUri))
                    {
                        throw new System.Security.SecurityException("Không phân tích được URL chuyển hướng.");
                    }
                    if (!SafePaths.IsSafeHttpsUri(nextUri))
                    {
                        throw new System.Security.SecurityException("Chặn chuyển hướng hạ cấp HTTP hoặc host không hợp lệ.");
                    }
                    if (isAllowedRedirect != null && !isAllowedRedirect(nextUri))
                    {
                        throw new System.Security.SecurityException("Chặn chuyển hướng sang host ngoài phạm vi cho phép: " + nextUri.Host);
                    }
                    currentUri = nextUri;
                    continue;
                }

                finalUri = currentUri;
                activeRequest = req;
                return resp;
            }

            throw new WebException("Quá số lần chuyển hướng HTTPS cho phép.");
        }

        private static string ReadUtf8BodyBounded(Stream stream, int maxBytes)
        {
            if (stream == null) return string.Empty;
            using (stream)
            using (var ms = new MemoryStream())
            {
                byte[] buf = new byte[8192];
                int total = 0;
                int read;
                while ((read = stream.Read(buf, 0, buf.Length)) > 0)
                {
                    total += read;
                    if (total > maxBytes)
                    {
                        return string.Empty;
                    }
                    ms.Write(buf, 0, read);
                }
                return Encoding.UTF8.GetString(ms.ToArray());
            }
        }

        private static bool IsTrustedInstallerHost(string host, string websiteHost, string apiHost)
        {
            if (string.IsNullOrWhiteSpace(host)) return false;
            string h = host.Trim().ToLowerInvariant();
            if (SafePaths.IsSameDomainOrSubdomain(h, websiteHost)) return true;
            if (SafePaths.IsSameDomainOrSubdomain(h, apiHost)) return true;
            if (SafePaths.IsAllowedDownloadHost(h)) return true;
            if (string.Equals(h, "release-assets.githubusercontent.com", StringComparison.OrdinalIgnoreCase)) return true;
            if (h.EndsWith(".r2.dev", StringComparison.OrdinalIgnoreCase) && h.Length > ".r2.dev".Length) return true;
            return false;
        }

        private static bool TryResolveTrustedInstallerUri(
            string rawUrl,
            Uri websiteBaseUri,
            Uri apiUri,
            bool allowSameOriginRelative,
            out Uri resolved)
        {
            resolved = null;
            if (string.IsNullOrWhiteSpace(rawUrl)) return false;
            string trimmed = rawUrl.Trim();
            if (trimmed.Length > 2048) return false;
            for (int i = 0; i < trimmed.Length; i++)
            {
                if (trimmed[i] <= 32) return false;
            }

            string websiteHost = websiteBaseUri != null ? websiteBaseUri.Host : string.Empty;
            string apiHost = apiUri != null ? apiUri.Host : string.Empty;

            if (allowSameOriginRelative &&
                trimmed.StartsWith("/", StringComparison.Ordinal) &&
                !trimmed.StartsWith("//", StringComparison.Ordinal) &&
                !trimmed.StartsWith("/\\", StringComparison.Ordinal))
            {
                if (websiteBaseUri == null || !SafePaths.IsSafeHttpsUri(websiteBaseUri)) return false;
                Uri candidate;
                if (!Uri.TryCreate(websiteBaseUri, trimmed, out candidate)) return false;
                if (!SafePaths.IsSafeHttpsUri(candidate)) return false;
                if (!SafePaths.IsSameHostOrWwwSibling(websiteBaseUri.Host, candidate.Host)) return false;
                resolved = candidate;
                return true;
            }

            Uri abs;
            if (!SafePaths.TryParseSafeHttpsUri(trimmed, out abs)) return false;
            if (!IsTrustedInstallerHost(abs.Host, websiteHost, apiHost)) return false;
            resolved = abs;
            return true;
        }

        private static string SanitizeVersionForFilename(string rawVersion)
        {
            if (string.IsNullOrWhiteSpace(rawVersion)) return "latest";
            string trimmed = rawVersion.Trim();
            var sb = new StringBuilder(trimmed.Length);
            for (int i = 0; i < trimmed.Length && sb.Length < 48; i++)
            {
                char c = trimmed[i];
                bool ok = (c >= '0' && c <= '9') ||
                          (c >= 'a' && c <= 'z') ||
                          (c >= 'A' && c <= 'Z') ||
                          c == '.' || c == '-' || c == '_';
                if (ok) sb.Append(c);
            }
            string cleaned = sb.ToString().Trim('.');
            while (cleaned.IndexOf("..", StringComparison.Ordinal) >= 0)
            {
                cleaned = cleaned.Replace("..", ".");
            }
            return string.IsNullOrEmpty(cleaned) ? "latest" : cleaned;
        }

        // ==================== VẼ GIAO DIỆN LAUNCHER ====================

        protected override void OnPaint(PaintEventArgs e)
        {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.TextRenderingHint = TextRenderingHint.ClearTypeGridFit;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;

            if (_renderedBgCache != null)
            {
                g.DrawImageUnscaled(_renderedBgCache, 0, 0);
            }
            else
            {
                g.Clear(BgFallback);
            }

            DrawTopBar(g);
            DrawHeroContent(g);
            DrawBottomDock(g);
        }

        private void DrawTopBar(Graphics g)
        {
            // Logo tròn Poké-crest vector sắc nét
            DrawBrandEmblem(g, new RectangleF(20f, 13f, 28f, 28f));

            using (var fBrand = new Font("Segoe UI", 11.5f, FontStyle.Bold))
            using (var fSub = new Font("Segoe UI", 10f, FontStyle.Bold))
            using (var fVer = new Font("Segoe UI", 8f, FontStyle.Bold))
            using (var bWhite = new SolidBrush(TextPrimary))
            using (var bGold = new SolidBrush(GoldLight))
            using (var bVerText = new SolidBrush(Color.FromArgb(224, 242, 254)))
            {
                float bx = 56f;
                g.DrawString("BOWCOBBLE", fBrand, bWhite, bx, 16f);
                SizeF bs = g.MeasureString("BOWCOBBLE", fBrand);
                float sx = bx + bs.Width - 2f;
                g.DrawString("VN", fSub, bGold, sx, 17.5f);
                SizeF ss = g.MeasureString("VN", fSub);

                string verText = "v" + (_manifest != null && !string.IsNullOrWhiteSpace(_manifest.Version) ? _manifest.Version : "0.5.2");
                SizeF vs = g.MeasureString(verText, fVer);
                var rcVer = new RectangleF(sx + ss.Width + 6f, 17f, vs.Width + 14f, 20f);
                FillRoundedRect(g, rcVer, 10f, Color.FromArgb(52, 56, 189, 248));
                DrawRoundedRect(g, rcVer, 10f, Color.FromArgb(110, 56, 189, 248), 1f);
                DrawCenteredText(g, verText, fVer, bVerText, rcVer);
            }

            // Nút Cài đặt (bánh răng), Thu nhỏ, Đóng
            DrawIconButton(g, _rcSettings, "settings", IconGlyph.Gear,
                Color.FromArgb(36, 255, 255, 255), Color.FromArgb(72, 255, 255, 255),
                Color.FromArgb(55, 255, 255, 255), TextPrimary);

            DrawIconButton(g, _rcMinimize, "min", IconGlyph.Minimize,
                Color.FromArgb(24, 255, 255, 255), Color.FromArgb(64, 255, 255, 255),
                Color.FromArgb(36, 255, 255, 255), TextMuted);

            DrawIconButton(g, _rcClose, "close", IconGlyph.Close,
                Color.FromArgb(24, 255, 255, 255), Color.FromArgb(205, 220, 38, 38),
                Color.FromArgb(36, 255, 255, 255), TextPrimary);
        }

        private void DrawHeroContent(Graphics g)
        {
            int leftX = 48;

            // 1. Pill trạng thái server live
            Color dotColor = EmeraldLight;
            string statusBadge = "SẴN SÀNG KẾT NỐI  •  1.21.1";
            if (_serverOnlineKnown && _serverOnline)
            {
                dotColor = Color.FromArgb(52, 211, 153);
                statusBadge = (_playersOnline >= 0 && _playersMax > 0)
                    ? ("TRỰC TUYẾN  •  " + _playersOnline + "/" + _playersMax + " NGƯỜI CHƠI")
                    : "MÁY CHỦ ĐANG TRỰC TUYẾN";
            }
            else if (_serverOnlineKnown && !_serverOnline)
            {
                dotColor = GoldLight;
                statusBadge = "MÁY CHỦ BOWCOBBLE VN  •  COBBLEMON 1.8.4";
            }

            using (var fBadge = new Font("Segoe UI", 8.2f, FontStyle.Bold))
            {
                SizeF sz = g.MeasureString(statusBadge, fBadge);
                var rcBadge = new RectangleF(leftX, 82f, sz.Width + 32f, 26f);
                FillRoundedRect(g, rcBadge, 13f, Color.FromArgb(145, 10, 18, 36));
                DrawRoundedRect(g, rcBadge, 13f, Color.FromArgb(115, dotColor.R, dotColor.G, dotColor.B), 1f);
                using (var bGlow = new SolidBrush(Color.FromArgb(80, dotColor)))
                using (var bDot = new SolidBrush(dotColor))
                using (var bTxt = new SolidBrush(Color.FromArgb(236, 253, 245)))
                {
                    g.FillEllipse(bGlow, leftX + 9f, 89f, 12f, 12f);
                    g.FillEllipse(bDot, leftX + 11.5f, 91.5f, 7f, 7f);
                    g.DrawString(statusBadge, fBadge, bTxt, leftX + 24f, 87.5f);
                }
            }

            // 2. Tiêu đề Hero lớn (đổ bóng mềm, khoảng cách thoáng cho dấu tiếng Việt)
            using (var fHero = new Font("Segoe UI", 39f, FontStyle.Bold))
            using (var fSubHero = new Font("Segoe UI", 21.5f, FontStyle.Bold))
            using (var fMeta = new Font("Segoe UI", 9.6f, FontStyle.Regular))
            using (var fDesc = new Font("Segoe UI", 9.8f, FontStyle.Regular))
            {
                using (var bShadow = new SolidBrush(Color.FromArgb(150, 0, 0, 0)))
                using (var bWhite = new SolidBrush(TextPrimary))
                {
                    g.DrawString("BOWCOBBLE", fHero, bShadow, leftX - 1f, 114f);
                    g.DrawString("BOWCOBBLE", fHero, bWhite, leftX - 3f, 112f);
                }

                // Thanh nhấn vàng-xanh mảnh căn giữa dòng VĨNH HÀ (cách chân COBBLEVN thoáng >= 14px)
                using (var barBrush = new LinearGradientBrush(
                    new RectangleF(leftX, 204f, 58f, 4f),
                    GoldLight, SkyLight, LinearGradientMode.Horizontal))
                {
                    FillRoundedRectBrush(g, new RectangleF(leftX, 204f, 58f, 4f), 2f, barBrush);
                }

                using (var bShadow = new SolidBrush(Color.FromArgb(140, 0, 0, 0)))
                using (var bGold = new SolidBrush(GoldLight))
                {
                    g.DrawString("VN  ·  bowcobble.io.vn", fSubHero, bShadow, leftX + 71f, 187f);
                    g.DrawString("VN  ·  bowcobble.io.vn", fSubHero, bGold, leftX + 69f, 185f);
                }

                using (var bCyan = new SolidBrush(Color.FromArgb(186, 230, 253)))
                {
                    g.DrawString("Minecraft 1.21.1   •   Fabric 0.20.1   •   Cobblemon 1.8.4", fMeta, bCyan, leftX, 233f);
                }

                using (var bDesc = new SolidBrush(TextMuted))
                {
                    var descRect = new RectangleF(leftX, 258f, 415f, 46f);
                    g.DrawString("Phiêu lưu 4 thế giới Pokémon, 10 Gym Vĩnh Hà, cốt truyện BDSP\nvà đấu Rank PvP công bằng — cài tự động trong 1 cú bấm.", fDesc, bDesc, descRect);
                }
            }

            // 3. Thẻ IP Server bấm là copy
            bool ipHover = (_hoverId == "ip");
            Color ipBg = _ipCopiedFlash
                ? Color.FromArgb(190, 6, 78, 59)
                : (ipHover ? Color.FromArgb(185, 22, 34, 62) : Color.FromArgb(165, 11, 18, 36));
            Color ipBorder = _ipCopiedFlash
                ? EmeraldLight
                : (ipHover ? GoldLight : Color.FromArgb(90, 148, 163, 184));

            FillRoundedRect(g, _rcIpPill, 11f, ipBg);
            DrawRoundedRect(g, _rcIpPill, 11f, ipBorder, ipHover || _ipCopiedFlash ? 1.5f : 1f);

            using (var fTiny = new Font("Segoe UI", 6.8f, FontStyle.Bold))
            using (var fIp = new Font("Consolas", 11.2f, FontStyle.Bold))
            using (var fCopy = new Font("Segoe UI", 8.4f, FontStyle.Bold))
            using (var bLbl = new SolidBrush(SkyLight))
            using (var bIp = new SolidBrush(TextPrimary))
            {
                g.DrawString("ĐỊA CHỈ IP SERVER", fTiny, bLbl, _rcIpPill.X + 14f, _rcIpPill.Y + 6f);
                string displayIp = string.IsNullOrWhiteSpace(_serverIp) ? "play.bowcobble.io.vn:25568" : _serverIp;
                if (displayIp.Length > 24) displayIp = displayIp.Substring(0, 23) + "…";
                g.DrawString(displayIp, fIp, bIp, _rcIpPill.X + 14f, _rcIpPill.Y + 20f);

                // Nút phụ "Sao chép" / "Đã chép" bên phải pill
                var rcTag = new RectangleF(_rcIpPill.Right - 96f, _rcIpPill.Y + 9f, 86f, 28f);
                FillRoundedRect(g, rcTag, 8f, _ipCopiedFlash
                    ? Color.FromArgb(220, 16, 185, 129)
                    : Color.FromArgb(ipHover ? 110 : 58, 255, 255, 255));

                DrawGlyph(g, _ipCopiedFlash ? IconGlyph.Check : IconGlyph.Copy,
                    new RectangleF(rcTag.X + 8f, rcTag.Y + 7f, 14f, 14f), TextPrimary);
                using (var bTag = new SolidBrush(TextPrimary))
                {
                    g.DrawString(_ipCopiedFlash ? "Đã chép!" : "Sao chép", fCopy, bTag, rcTag.X + 25f, rcTag.Y + 6.5f);
                }
            }

            // 4. Hai nút link nhanh: Discord & Website
            DrawSocialPill(g, _rcDiscord, "discord", IconGlyph.Discord, "Discord",
                Color.FromArgb(158, 30, 38, 78), Color.FromArgb(220, 88, 101, 242),
                Color.FromArgb(145, 129, 140, 248));

            DrawSocialPill(g, _rcWebsite, "website", IconGlyph.Globe, "Website",
                Color.FromArgb(158, 12, 34, 58), Color.FromArgb(210, 2, 132, 199),
                Color.FromArgb(145, 56, 189, 248));
            DrawSocialPill(g, _rcCheck, "check", IconGlyph.Update, _checking ? "Đang kiểm tra..." : _checkLabel,
                Color.FromArgb(213, 8, 33, 50), Color.FromArgb(225, 8, 109, 102), Color.FromArgb(190, 56, 215, 189));
        }

        private void DrawBottomDock(Graphics g)
        {
            int leftX = 48;
            int dockY = WinH - DockH;
            int infoW = _rcPrimaryBtn.X - leftX - 30;

            if (_state == LauncherPrimaryState.Busy)
            {
                // Tiêu đề + tốc độ / % khi đang cài
                using (var fTitle = new Font("Segoe UI", 10.2f, FontStyle.Bold))
                using (var fPct = new Font("Segoe UI", 10.5f, FontStyle.Bold))
                using (var fSub = new Font("Segoe UI", 8.6f, FontStyle.Regular))
                using (var bWhite = new SolidBrush(TextPrimary))
                using (var bGold = new SolidBrush(GoldLight))
                using (var bSub = new SolidBrush(TextSub))
                {
                    g.DrawString(_statusTitle, fTitle, bWhite, leftX, dockY + 22f);
                    string rightLabel = string.IsNullOrEmpty(_speedBadge)
                        ? (_progressPercent + "%")
                        : (_speedBadge + "   •   " + _progressPercent + "%");
                    SizeF rs = g.MeasureString(rightLabel, fPct);
                    g.DrawString(rightLabel, fPct, bGold, leftX + infoW - rs.Width - 52f, dockY + 21f);

                    // Thanh tiến trình bo tròn có hiệu ứng ánh sáng chạy (shimmer)
                    var track = new RectangleF(leftX, dockY + 50f, infoW - 52f, 12f);
                    FillRoundedRect(g, track, 6f, Color.FromArgb(255, 22, 32, 54));
                    DrawRoundedRect(g, track, 6f, Color.FromArgb(55, 148, 163, 184), 1f);

                    float fillW = Math.Max(12f, track.Width * Math.Max(0, Math.Min(100, _progressPercent)) / 100f);
                    if (_progressPercent > 0)
                    {
                        var fillRect = new RectangleF(track.X, track.Y, fillW, track.Height);
                        using (var pGrad = new LinearGradientBrush(
                            track, SkyLight, GoldLight, LinearGradientMode.Horizontal))
                        {
                            FillRoundedRectBrush(g, fillRect, 6f, pGrad);
                        }
                        // Shimmer wave
                        float sx = track.X + (_shimmerPhase * fillW);
                        var oldClip = g.Clip;
                        using (var clipPath = CreateRoundedPath(fillRect, 6f))
                        {
                            g.SetClip(clipPath, CombineMode.Intersect);
                            var shRect = new RectangleF(sx - 35f, track.Y, 70f, track.Height);
                            using (var shBrush = new LinearGradientBrush(
                                shRect, Color.FromArgb(0, 255, 255, 255), Color.FromArgb(0, 255, 255, 255),
                                LinearGradientMode.Horizontal))
                            {
                                var cb = new ColorBlend(3);
                                cb.Colors = new[] { Color.FromArgb(0, 255, 255, 255), Color.FromArgb(130, 255, 255, 255), Color.FromArgb(0, 255, 255, 255) };
                                cb.Positions = new[] { 0f, 0.5f, 1f };
                                shBrush.InterpolationColors = cb;
                                g.FillRectangle(shBrush, shRect);
                            }
                        }
                        g.Clip = oldClip;
                    }

                    g.DrawString(_statusSubtitle, fSub, bSub, new RectangleF(leftX, dockY + 69f, infoW - 40f, 22f));
                }

                // Nút Hủy gọn bên phải thanh tiến trình
                bool cancelHover = (_hoverId == "cancel");
                using (var fCancel = new Font("Segoe UI", 8.8f, FontStyle.Bold))
                using (var bCancel = new SolidBrush(cancelHover ? Color.FromArgb(248, 113, 113) : TextSub))
                {
                    DrawCenteredText(g, "Hủy", fCancel, bCancel, _rcCancelLink);
                }
            }
            else
            {
                // Khi nghỉ: hiển thị gọn gàng 2 dòng trạng thái + biểu tượng chấm màu
                Color stateDot = _state == LauncherPrimaryState.ReadyToPlay
                    ? EmeraldLight
                    : (_state == LauncherPrimaryState.UpdateAvailable ? SkyLight : GoldLight);

                using (var bGlow = new SolidBrush(Color.FromArgb(65, stateDot)))
                using (var bDot = new SolidBrush(stateDot))
                {
                    g.FillEllipse(bGlow, leftX, dockY + 32f, 16f, 16f);
                    g.FillEllipse(bDot, leftX + 4f, dockY + 36f, 8f, 8f);
                }

                using (var fTitle = new Font("Segoe UI", 12.2f, FontStyle.Bold))
                using (var fSub = new Font("Segoe UI", 9.2f, FontStyle.Regular))
                using (var bTitle = new SolidBrush(TextPrimary))
                using (var bSub = new SolidBrush(TextSub))
                {
                    g.DrawString(_statusTitle, fTitle, bTitle, leftX + 24f, dockY + 28f);
                    g.DrawString(_statusSubtitle, fSub, bSub, new RectangleF(leftX + 24f, dockY + 55f, infoW - 24f, 26f));
                }
            }

            // Nút hành động chính (CÀI ĐẶT / CẬP NHẬT / CHƠI NGAY / ĐANG CÀI...)
            DrawPrimaryActionButton(g);
        }

        private void DrawPrimaryActionButton(Graphics g)
        {
            bool hover = (_hoverId == "primary") && _state != LauncherPrimaryState.Busy;
            bool pressed = (_pressedId == "primary") && _state != LauncherPrimaryState.Busy;

            RectangleF rc = _rcPrimaryBtn;
            if (pressed) rc.Offset(0f, 1.5f);

            Color cTop, cBot, glow, fg;
            string label;
            IconGlyph glyph;

            switch (_state)
            {
                case LauncherPrimaryState.ReadyToPlay:
                    cTop = hover ? Color.FromArgb(52, 211, 153) : EmeraldLight;
                    cBot = hover ? Color.FromArgb(16, 185, 129) : EmeraldDark;
                    glow = Color.FromArgb(hover ? 120 : 65, 16, 185, 129);
                    fg = TextPrimary;
                    label = "CHƠI NGAY";
                    glyph = IconGlyph.Play;
                    break;
                case LauncherPrimaryState.UpdateAvailable:
                    cTop = hover ? Color.FromArgb(125, 211, 252) : SkyLight;
                    cBot = hover ? Color.FromArgb(14, 165, 233) : SkyDark;
                    glow = Color.FromArgb(hover ? 120 : 65, 56, 189, 248);
                    fg = TextPrimary;
                    label = "CẬP NHẬT";
                    glyph = IconGlyph.Update;
                    break;
                case LauncherPrimaryState.Busy:
                    cTop = Color.FromArgb(190, 30, 41, 59);
                    cBot = Color.FromArgb(200, 15, 23, 42);
                    glow = Color.FromArgb(0, 0, 0, 0);
                    fg = TextSub;
                    label = "ĐANG XỬ LÝ...";
                    glyph = IconGlyph.Spinner;
                    break;
                default:
                    cTop = hover ? Color.FromArgb(254, 240, 138) : GoldLight;
                    cBot = hover ? Color.FromArgb(250, 204, 21) : GoldMain;
                    glow = Color.FromArgb(hover ? 130 : 72, 250, 204, 21);
                    fg = GoldInk;
                    label = "CÀI ĐẶT";
                    glyph = IconGlyph.Download;
                    break;
            }

            // Vầng sáng mềm xung quanh nút chính
            if (glow.A > 0)
            {
                for (int i = 3; i >= 1; i--)
                {
                    var gRc = RectangleF.Inflate(rc, i * 2.5f, i * 2.2f);
                    DrawRoundedRect(g, gRc, 14f + i, Color.FromArgb(glow.A / (i + 1), glow), 2.5f);
                }
            }

            using (var grad = new LinearGradientBrush(rc, cTop, cBot, LinearGradientMode.Vertical))
            {
                FillRoundedRectBrush(g, rc, 13f, grad);
            }
            // Viền highlight đỉnh nút tạo độ nổi 3D cao cấp
            DrawRoundedRect(g, rc, 13f, Color.FromArgb(_state == LauncherPrimaryState.Busy ? 55 : 150, 255, 255, 255), 1.2f);

            using (var fBtn = new Font("Segoe UI", 14f, FontStyle.Bold))
            using (var bFg = new SolidBrush(fg))
            {
                SizeF ts = g.MeasureString(label, fBtn);
                float iconSize = 19f;
                float gap = 10f;
                float totalW = iconSize + gap + ts.Width;
                float startX = rc.X + (rc.Width - totalW) / 2f;
                float iconY = rc.Y + (rc.Height - iconSize) / 2f;
                DrawGlyph(g, glyph, new RectangleF(startX, iconY, iconSize, iconSize), fg);
                g.DrawString(label, fBtn, bFg, startX + iconSize + gap, rc.Y + (rc.Height - ts.Height) / 2f - 0.5f);
            }
        }

        private void DrawSocialPill(Graphics g, Rectangle rc, string id, IconGlyph glyph, string text,
            Color bgNormal, Color bgHover, Color borderCol)
        {
            bool hover = (_hoverId == id);
            bool pressed = (_pressedId == id);
            RectangleF r = rc;
            if (pressed) r.Offset(0f, 1f);

            FillRoundedRect(g, r, 10f, hover ? bgHover : bgNormal);
            DrawRoundedRect(g, r, 10f, hover ? Color.FromArgb(220, 255, 255, 255) : borderCol, hover ? 1.3f : 1f);

            using (var f = new Font("Segoe UI", 10f, FontStyle.Bold))
            using (var b = new SolidBrush(TextPrimary))
            {
                SizeF ts = g.MeasureString(text, f);
                float iconS = 17f;
                float gap = 9f;
                float total = iconS + gap + ts.Width;
                float sx = r.X + (r.Width - total) / 2f;
                DrawGlyph(g, glyph, new RectangleF(sx, r.Y + (r.Height - iconS) / 2f, iconS, iconS), TextPrimary);
                g.DrawString(text, f, b, sx + iconS + gap, r.Y + (r.Height - ts.Height) / 2f);
            }
        }

        private void DrawIconButton(Graphics g, Rectangle rc, string id, IconGlyph glyph,
            Color bgNormal, Color bgHover, Color borderCol, Color fg)
        {
            bool hover = (_hoverId == id);
            FillRoundedRect(g, rc, 8f, hover ? bgHover : bgNormal);
            DrawRoundedRect(g, rc, 8f, hover ? Color.FromArgb(120, 255, 255, 255) : borderCol, 1f);
            float pad = 8f;
            DrawGlyph(g, glyph, new RectangleF(rc.X + (rc.Width - 14f) / 2f, rc.Y + pad, 14f, 14f), fg);
        }

        private static void DrawBrandEmblem(Graphics g, RectangleF rc)
        {
            // Nửa trên xanh thiên thanh, nửa dưới vàng kim, vạch navy + lõi kim cương sáng
            using (var topGrad = new LinearGradientBrush(rc, SkyLight, SkyDark, LinearGradientMode.Vertical))
            using (var botGrad = new LinearGradientBrush(rc, GoldLight, GoldMain, LinearGradientMode.Vertical))
            using (var bInk = new SolidBrush(Color.FromArgb(10, 16, 34)))
            using (var bWhite = new SolidBrush(TextPrimary))
            {
                g.FillPie(topGrad, rc.X, rc.Y, rc.Width, rc.Height, 180f, 180f);
                g.FillPie(botGrad, rc.X, rc.Y, rc.Width, rc.Height, 0f, 180f);
                float midY = rc.Y + rc.Height / 2f;
                g.FillRectangle(bInk, rc.X, midY - 2.3f, rc.Width, 4.6f);
                g.FillEllipse(bInk, rc.X + rc.Width / 2f - 5.6f, midY - 5.6f, 11.2f, 11.2f);
                g.FillEllipse(bWhite, rc.X + rc.Width / 2f - 3.3f, midY - 3.3f, 6.6f, 6.6f);
                using (var rim = new Pen(Color.FromArgb(170, 255, 255, 255), 1.2f))
                {
                    g.DrawEllipse(rim, rc);
                }
            }
        }

        private void DrawGlyph(Graphics g, IconGlyph glyph, RectangleF r, Color color)
        {
            float cx = r.X + r.Width / 2f;
            float cy = r.Y + r.Height / 2f;
            float s = Math.Min(r.Width, r.Height);

            using (var p = new Pen(color, Math.Max(1.6f, s * 0.125f)))
            using (var b = new SolidBrush(color))
            {
                p.StartCap = LineCap.Round;
                p.EndCap = LineCap.Round;
                p.LineJoin = LineJoin.Round;

                switch (glyph)
                {
                    case IconGlyph.Play:
                    {
                        var pts = new[]
                        {
                            new PointF(r.X + s * 0.24f, r.Y + s * 0.14f),
                            new PointF(r.X + s * 0.88f, cy),
                            new PointF(r.X + s * 0.24f, r.Y + s * 0.86f)
                        };
                        g.FillPolygon(b, pts);
                        break;
                    }
                    case IconGlyph.Download:
                    {
                        g.DrawLine(p, cx, r.Y + s * 0.14f, cx, r.Y + s * 0.66f);
                        g.DrawLine(p, cx - s * 0.24f, r.Y + s * 0.44f, cx, r.Y + s * 0.68f);
                        g.DrawLine(p, cx + s * 0.24f, r.Y + s * 0.44f, cx, r.Y + s * 0.68f);
                        g.DrawLine(p, r.X + s * 0.18f, r.Y + s * 0.86f, r.X + s * 0.82f, r.Y + s * 0.86f);
                        break;
                    }
                    case IconGlyph.Update:
                    {
                        var arc = RectangleF.Inflate(r, -s * 0.14f, -s * 0.14f);
                        g.DrawArc(p, arc, -60f, 290f);
                        g.DrawLine(p, r.X + s * 0.72f, r.Y + s * 0.12f, r.X + s * 0.80f, r.Y + s * 0.36f);
                        g.DrawLine(p, r.X + s * 0.56f, r.Y + s * 0.34f, r.X + s * 0.80f, r.Y + s * 0.36f);
                        break;
                    }
                    case IconGlyph.Spinner:
                    {
                        var arc = RectangleF.Inflate(r, -s * 0.16f, -s * 0.16f);
                        float ang = (_shimmerPhase * 360f) % 360f;
                        g.DrawArc(p, arc, ang, 250f);
                        break;
                    }
                    case IconGlyph.Gear:
                    {
                        float ro = s * 0.42f;
                        float ri = s * 0.28f;
                        for (int i = 0; i < 8; i++)
                        {
                            double a = i * Math.PI / 4.0;
                            float x1 = cx + (float)(Math.Cos(a) * ri);
                            float y1 = cy + (float)(Math.Sin(a) * ri);
                            float x2 = cx + (float)(Math.Cos(a) * ro);
                            float y2 = cy + (float)(Math.Sin(a) * ro);
                            g.DrawLine(p, x1, y1, x2, y2);
                        }
                        g.DrawEllipse(p, cx - s * 0.22f, cy - s * 0.22f, s * 0.44f, s * 0.44f);
                        break;
                    }
                    case IconGlyph.Minimize:
                    {
                        g.DrawLine(p, r.X + 2f, cy + 2f, r.Right - 2f, cy + 2f);
                        break;
                    }
                    case IconGlyph.Close:
                    {
                        g.DrawLine(p, r.X + 2.5f, r.Y + 2.5f, r.Right - 2.5f, r.Bottom - 2.5f);
                        g.DrawLine(p, r.Right - 2.5f, r.Y + 2.5f, r.X + 2.5f, r.Bottom - 2.5f);
                        break;
                    }
                    case IconGlyph.Copy:
                    {
                        var back = new RectangleF(r.X + s * 0.14f, r.Y + s * 0.10f, s * 0.56f, s * 0.62f);
                        var front = new RectangleF(r.X + s * 0.34f, r.Y + s * 0.28f, s * 0.54f, s * 0.62f);
                        using (var thin = new Pen(color, 1.35f))
                        {
                            g.DrawRectangle(thin, back.X, back.Y, back.Width, back.Height);
                            g.DrawRectangle(thin, front.X, front.Y, front.Width, front.Height);
                        }
                        break;
                    }
                    case IconGlyph.Check:
                    {
                        g.DrawLine(p, r.X + s * 0.18f, cy, r.X + s * 0.42f, r.Y + s * 0.76f);
                        g.DrawLine(p, r.X + s * 0.42f, r.Y + s * 0.76f, r.X + s * 0.84f, r.Y + s * 0.24f);
                        break;
                    }
                    case IconGlyph.Discord:
                    {
                        // Biểu tượng chat/controller tối giản chuẩn nhận diện Discord
                        var body = new RectangleF(r.X + s * 0.08f, r.Y + s * 0.22f, s * 0.84f, s * 0.56f);
                        FillRoundedRect(g, body, s * 0.24f, color);
                        using (var eye = new SolidBrush(Color.FromArgb(240, 32, 40, 82)))
                        {
                            g.FillEllipse(eye, r.X + s * 0.29f, r.Y + s * 0.42f, s * 0.14f, s * 0.16f);
                            g.FillEllipse(eye, r.X + s * 0.57f, r.Y + s * 0.42f, s * 0.14f, s * 0.16f);
                        }
                        break;
                    }
                    case IconGlyph.Globe:
                    {
                        var oval = RectangleF.Inflate(r, -s * 0.10f, -s * 0.10f);
                        using (var thin = new Pen(color, 1.4f))
                        {
                            g.DrawEllipse(thin, oval);
                            g.DrawEllipse(thin, cx - oval.Width * 0.26f, oval.Y, oval.Width * 0.52f, oval.Height);
                            g.DrawLine(thin, oval.X + 1f, cy, oval.Right - 1f, cy);
                        }
                        break;
                    }
                }
            }
        }

        private static GraphicsPath CreateRoundedPath(RectangleF r, float radius)
        {
            float d = Math.Min(radius * 2f, Math.Min(r.Width, r.Height));
            var path = new GraphicsPath();
            if (d <= 0.5f)
            {
                path.AddRectangle(r);
                return path;
            }
            path.AddArc(r.X, r.Y, d, d, 180f, 90f);
            path.AddArc(r.Right - d, r.Y, d, d, 270f, 90f);
            path.AddArc(r.Right - d, r.Bottom - d, d, d, 0f, 90f);
            path.AddArc(r.X, r.Bottom - d, d, d, 90f, 90f);
            path.CloseFigure();
            return path;
        }

        private static void FillRoundedRect(Graphics g, RectangleF r, float radius, Color c)
        {
            using (var b = new SolidBrush(c))
            {
                FillRoundedRectBrush(g, r, radius, b);
            }
        }

        private static void FillRoundedRectBrush(Graphics g, RectangleF r, float radius, Brush b)
        {
            using (var path = CreateRoundedPath(r, radius))
            {
                g.FillPath(b, path);
            }
        }

        private static void DrawRoundedRect(Graphics g, RectangleF r, float radius, Color c, float width)
        {
            using (var path = CreateRoundedPath(r, radius))
            using (var p = new Pen(c, width))
            {
                g.DrawPath(p, path);
            }
        }

        private static void DrawCenteredText(Graphics g, string text, Font font, Brush brush, RectangleF rect)
        {
            using (var sf = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
            {
                g.DrawString(text, font, brush, rect, sf);
            }
        }

        // ==================== TƯƠNG TÁC CHUỘT & KÉO CỬA SỔ ====================

        private string HitTest(Point pt)
        {
            if (_rcClose.Contains(pt)) return "close";
            if (_rcMinimize.Contains(pt)) return "min";
            if (_rcSettings.Contains(pt)) return "settings";
            if (_rcIpPill.Contains(pt)) return "ip";
            if (_rcDiscord.Contains(pt)) return "discord";
            if (_rcWebsite.Contains(pt)) return "website";
            if (_rcCheck.Contains(pt) && !_checking && _cts == null) return "check";
            if (_rcPrimaryBtn.Contains(pt)) return "primary";
            if (_state == LauncherPrimaryState.Busy && _rcCancelLink.Contains(pt)) return "cancel";
            return string.Empty;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            base.OnMouseMove(e);
            string hit = HitTest(e.Location);
            if (hit != _hoverId)
            {
                _hoverId = hit;
                Cursor = string.IsNullOrEmpty(hit) || (hit == "primary" && _state == LauncherPrimaryState.Busy)
                    ? Cursors.Default
                    : Cursors.Hand;
                Invalidate();
            }

            if (hit != _lastTipTarget)
            {
                _lastTipTarget = hit;
                if (hit == "settings") _tooltip.SetToolTip(this, "Cài đặt nâng cao (RAM, đồ họa, thư mục, sửa lỗi)");
                else if (hit == "ip") _tooltip.SetToolTip(this, "Bấm để sao chép IP máy chủ");
                else if (hit == "discord") _tooltip.SetToolTip(this, _discordUrl);
                else if (hit == "website") _tooltip.SetToolTip(this, _websiteUrl);
                else _tooltip.SetToolTip(this, string.Empty);
            }
        }

        protected override void OnMouseLeave(EventArgs e)
        {
            base.OnMouseLeave(e);
            if (!string.IsNullOrEmpty(_hoverId))
            {
                _hoverId = string.Empty;
                Cursor = Cursors.Default;
                Invalidate();
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            base.OnMouseDown(e);
            if (e.Button != MouseButtons.Left) return;

            string hit = HitTest(e.Location);
            if (string.IsNullOrEmpty(hit))
            {
                // Kéo cửa sổ tự do ở thanh tiêu đề hoặc nền trống
                ReleaseCapture();
                SendMessage(Handle, WmNcLButtonDown, (IntPtr)HtCaption, IntPtr.Zero);
                return;
            }
            _pressedId = hit;
            Invalidate();
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            base.OnMouseUp(e);
            if (e.Button != MouseButtons.Left) return;
            string hit = HitTest(e.Location);
            string wasPressed = _pressedId;
            _pressedId = string.Empty;
            Invalidate();

            if (string.IsNullOrEmpty(hit) || hit != wasPressed) return;

            switch (hit)
            {
                case "close":
                    Close();
                    break;
                case "min":
                    WindowState = FormWindowState.Minimized;
                    break;
                case "settings":
                    OpenSettingsDialog();
                    break;
                case "ip":
                    CopyServerIp();
                    break;
                case "discord":
                    OpenSafeUrl(_discordUrl);
                    break;
                case "website":
                    OpenSafeUrl(_websiteUrl);
                    break;
                case "check":
                    StartBackgroundUpdateCheck();
                    break;
                case "primary":
                    HandlePrimaryAction();
                    break;
                case "cancel":
                    if (_cts != null)
                    {
                        _statusSubtitle = "Đang hủy an toàn...";
                        _cts.Cancel();
                        Invalidate();
                    }
                    break;
            }
        }

        // ==================== HÀNH ĐỘNG CHÍNH (CÀI ĐẶT / CẬP NHẬT / CHƠI NGAY) ====================

        private void CopyServerIp()
        {
            try
            {
                string ip = string.IsNullOrWhiteSpace(_serverIp) ? "play.bowcobble.io.vn:25568" : _serverIp.Trim();
                Clipboard.SetText(ip);
                _ipCopiedFlash = true;
                _copyTimer.Stop();
                _copyTimer.Start();
                Invalidate(_rcIpPill);
            }
            catch { }
        }

        private static void OpenSafeUrl(string rawUrl)
        {
            if (string.IsNullOrWhiteSpace(rawUrl)) return;
            Uri uri;
            if (!Uri.TryCreate(rawUrl.Trim(), UriKind.Absolute, out uri)) return;
            if (!string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                !string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase))
            {
                return;
            }
            try
            {
                Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
            }
            catch { }
        }

        private void HandlePrimaryAction()
        {
            if (_state == LauncherPrimaryState.Busy) return;
            if (_checking)
            {
                _statusSubtitle = "Đang kiểm tra bản mới nhất, vui lòng chờ...";
                Invalidate();
                return;
            }

            if (_state == LauncherPrimaryState.ReadyToPlay)
            {
                LaunchMinecraftClient();
                return;
            }

            if (_state == LauncherPrimaryState.UpdateAvailable && !_remoteInstallerUpdateNeeded &&
                _remoteRpUpdateNeeded && !_payloadUpdateNeeded)
            {
                StartPackUpdate();
                return;
            }

            if (_state == LauncherPrimaryState.UpdateAvailable && _remoteInstallerUpdateNeeded)
            {
                StartOnlineUpdaterDownload();
                return;
            }

            StartInstallOrUpdate(false);
        }

        private async void StartPackUpdate()
        {
            if (_cts != null || !_remoteRpUpdateNeeded) return;
            string root = _minecraftDir;
            string version = string.IsNullOrWhiteSpace(_manifest.VersionId) ? InstallEngine.DefaultVersionId : _manifest.VersionId;
            string hash = _remoteRpSha256;
            var url = new Uri(new Uri(_updateApiUrl), "/api/launcher/files/" + PackUpdate.Relative);
            _cts = new CancellationTokenSource();
            var token = _cts.Token;
            _updatingPack = _isDownloadingUpdate = true;
            _state = LauncherPrimaryState.Busy;
            _statusTitle = "Đang cập nhật giao diện";
            _statusSubtitle = "Đang kết nối máy chủ...";
            _progressPercent = 1;
            _animTimer.Start();
            Invalidate();
            string message;
            try
            {
                await Task.Run(delegate
                {
                    Uri final;
                    HttpWebRequest req;
                    using (var response = OpenHttpsWithSafeRedirects(url, 10000, 30000, "BowCobble-Launcher",
                        MaxUpdateRedirects, next => SafePaths.IsSameHostOrWwwSibling(url.Host, next.Host),
                        token, out final, out req))
                    using (token.Register(req.Abort))
                    using (var stream = response.GetResponseStream())
                    {
                        long size = response.ContentLength;
                        long last = -524288;
                        PackUpdate.Apply(root, version, stream, size, hash, token, delegate(long bytes)
                        {
                            if (bytes - last < 524288 && bytes != size) return;
                            last = bytes;
                            BeginInvoke((Action)delegate
                            {
                                if (!_updatingPack) return;
                                _progressPercent = size > 0 ? (int)Math.Min(98, bytes * 98 / size) : 20;
                                _statusSubtitle = "Đã tải " + SafePaths.FormatBytes(bytes) +
                                    (size > 0 ? " / " + SafePaths.FormatBytes(size) : "");
                            });
                        });
                    }
                });
                _remoteRpUpdateNeeded = false;
                _remoteRpSha256 = string.Empty;
                _checkLabel = "Kiểm tra cập nhật";
                message = "Đã cập nhật giao diện. Mở lại game để sử dụng.";
            }
            catch (Exception ex)
            {
                AppendLog("[update] " + ex.Message);
                message = token.IsCancellationRequested ? "Đã hủy cập nhật." :
                    "Cập nhật lỗi. Đóng Minecraft rồi thử lại. Xem nhật ký trong Cài đặt.";
            }
            finally
            {
                _animTimer.Stop();
                _updatingPack = _isDownloadingUpdate = false;
                _cts.Dispose();
                _cts = null;
            }
            RefreshInstallState();
            _statusSubtitle = message;
            Invalidate();
        }

        private string GetDownloadPageUrl()
        {
            string baseUrl = string.IsNullOrWhiteSpace(_websiteUrl) ? "https://bowcobble.io.vn" : _websiteUrl.Trim();
            return baseUrl.TrimEnd('/') + "/download";
        }

        private void FallbackToDownloadPage(string vietnameseMessage, bool isWarning)
        {
            string pageUrl = GetDownloadPageUrl();
            AppendLog("[update] " + vietnameseMessage + " -> mở " + pageUrl);
            RefreshInstallState();
            _statusTitle = isWarning ? "Không thể tự tải bản cập nhật" : "Mở trang tải bản cập nhật";
            _statusSubtitle = vietnameseMessage;
            Invalidate();
            MessageBox.Show(
                this,
                vietnameseMessage + "\n\nTrình duyệt sẽ mở trang tải chính thức để bạn tải thủ công:\n" + pageUrl,
                "Cập nhật BowCobble VN",
                MessageBoxButtons.OK,
                isWarning ? MessageBoxIcon.Warning : MessageBoxIcon.Information);
            OpenSafeUrl(pageUrl);
        }

        private void StartOnlineUpdaterDownload()
        {
            if (_cts != null) return;

            Uri downloadUri;
            if (string.IsNullOrWhiteSpace(_remoteDownloadUrl) ||
                !SafePaths.TryParseSafeHttpsUri(_remoteDownloadUrl, out downloadUri))
            {
                FallbackToDownloadPage("Không có liên kết HTTPS tin cậy để tự tải bộ cài mới.", false);
                return;
            }

            if (_remoteDownloadSha256Invalid)
            {
                FallbackToDownloadPage("Mã kiểm tra SHA-256 từ máy chủ không hợp lệ.", true);
                return;
            }

            string expectedSha256 = _remoteDownloadSha256;
            if (!SafePaths.IsValidSha256Hex(expectedSha256))
            {
                FallbackToDownloadPage("Bản cập nhật chưa có mã xác thực SHA-256 trên máy chủ.", false);
                return;
            }

            Uri websiteUri;
            string websiteHost = SafePaths.TryParseSafeHttpsUri(_websiteUrl, out websiteUri) ? websiteUri.Host : string.Empty;
            Uri apiUri;
            string apiHost = SafePaths.TryParseSafeHttpsUri(_updateApiUrl, out apiUri) ? apiUri.Host : string.Empty;
            Uri extUri;
            string expectedExternalHost = SafePaths.TryParseSafeHttpsUri(_remoteExternalUrl, out extUri) ? extUri.Host : string.Empty;

            if (!IsTrustedInstallerHost(downloadUri.Host, websiteHost, apiHost))
            {
                FallbackToDownloadPage("Tên miền tải bộ cài không nằm trong danh sách tin cậy.", true);
                return;
            }

            string currentVer = _manifest != null && !string.IsNullOrWhiteSpace(_manifest.Version)
                ? _manifest.Version.Trim()
                : "0.5.2";
            string targetVer = !string.IsNullOrWhiteSpace(_remoteLatestVersion) ? _remoteLatestVersion.Trim() : currentVer;
            string safeVer = SanitizeVersionForFilename(targetVer);

            _cts = new CancellationTokenSource();
            _isDownloadingUpdate = true;
            _state = LauncherPrimaryState.Busy;
            _progressPercent = 1;
            _statusTitle = "Đang tải BowCobble VN v" + targetVer + "...";
            _statusSubtitle = "Đang kết nối máy chủ tải an toàn (HTTPS)...";
            _speedBadge = string.Empty;
            _animTimer.Start();
            Invalidate();

            CancellationToken ct = _cts.Token;
            AppendLog("[update] Bắt đầu tải bản cập nhật từ " + downloadUri.AbsoluteUri);

            Task.Run(delegate
            {
                // Lối tắt trên Desktop phải còn dùng được sau khi Windows dọn Temp.
                string cache = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "BowCobble", "Updates");
                string destExePath = Path.Combine(cache, "CobbleVN-Setup-" + safeVer + "-" + expectedSha256.Substring(0, 16) + ".exe");
                string partPath = destExePath + ".part-" + Guid.NewGuid().ToString("N").Substring(0, 8);
                bool movedToDest = false;
                Exception err = null;

                Action<int, string, string> pushProgress = delegate(int pct, string subtitle, string speed)
                {
                    try
                    {
                        if (IsDisposed || !IsHandleCreated) return;
                        BeginInvoke((Action)delegate
                        {
                            if (!_isDownloadingUpdate) return;
                            _progressPercent = Math.Max(0, Math.Min(100, pct));
                            if (!string.IsNullOrWhiteSpace(subtitle)) _statusSubtitle = subtitle;
                            _speedBadge = speed ?? string.Empty;
                            Invalidate(new Rectangle(0, WinH - DockH, WinW, DockH));
                        });
                    }
                    catch { }
                };

                try
                {
                    Directory.CreateDirectory(cache);
                    if (!File.Exists(destExePath) || !SafePaths.ConstantTimeHexEquals(SafePaths.ComputeSha256(destExePath), expectedSha256))
                    {
                        Uri finalDlUri;
                        HttpWebRequest activeReq;
                        using (HttpWebResponse resp = OpenHttpsWithSafeRedirects(
                            downloadUri,
                            15000,
                            30000,
                            "CobbleVN-Launcher/" + currentVer,
                            MaxUpdateRedirects,
                            delegate(Uri nextUri)
                            {
                                if (SafePaths.IsSameHostOrWwwSibling(downloadUri.Host, nextUri.Host)) return true;
                                if (!string.IsNullOrEmpty(expectedExternalHost) &&
                                    SafePaths.IsSameHostOrWwwSibling(expectedExternalHost, nextUri.Host)) return true;
                                return IsTrustedInstallerHost(nextUri.Host, websiteHost, apiHost);
                            },
                            ct,
                            out finalDlUri,
                            out activeReq))
                        {
                            int statusCode = (int)resp.StatusCode;
                            if (statusCode != 200)
                            {
                                throw new WebException("Máy chủ trả về HTTP " + statusCode + ".");
                            }

                            string contentType = resp.ContentType ?? string.Empty;
                            if (contentType.IndexOf("text/html", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                contentType.IndexOf("application/json", StringComparison.OrdinalIgnoreCase) >= 0)
                            {
                                throw new InvalidDataException("Máy chủ trả về trang web thay vì file bộ cài .exe.");
                            }

                            long totalBytes = resp.ContentLength;
                            if (totalBytes > MaxInstallerDownloadBytes)
                            {
                                throw new InvalidDataException("Dung lượng file cập nhật vượt quá giới hạn an toàn (2 GB).");
                            }
                            if (totalBytes > 0 && totalBytes < MinInstallerDownloadBytes)
                            {
                                throw new InvalidDataException("Dung lượng file cập nhật quá nhỏ (" + SafePaths.FormatBytes(totalBytes) + ").");
                            }

                            long downloaded = 0;
                            byte[] buffer = new byte[65536];
                            var sw = Stopwatch.StartNew();
                            long lastUiMs = -200;

                            using (ct.Register(delegate { try { if (activeReq != null) activeReq.Abort(); } catch { } }))
                            using (Stream netStream = resp.GetResponseStream())
                            using (var fs = new FileStream(partPath, FileMode.Create, FileAccess.Write, FileShare.None, 65536))
                            {
                                if (netStream == null)
                                {
                                    throw new IOException("Không mở được luồng tải dữ liệu.");
                                }
                                int read;
                                while ((read = netStream.Read(buffer, 0, buffer.Length)) > 0)
                                {
                                    ct.ThrowIfCancellationRequested();
                                    downloaded += read;
                                    if (downloaded > MaxInstallerDownloadBytes)
                                    {
                                        throw new InvalidDataException("File tải về vượt quá giới hạn an toàn (2 GB).");
                                    }
                                    fs.Write(buffer, 0, read);

                                    long nowMs = sw.ElapsedMilliseconds;
                                    if (nowMs - lastUiMs >= 100)
                                    {
                                        lastUiMs = nowMs;
                                        double secs = Math.Max(0.1, nowMs / 1000.0);
                                        double mbps = (downloaded / (1024.0 * 1024.0)) / secs;
                                        string speedLabel = mbps > 0.05 ? (mbps.ToString("0.0") + " MB/s") : string.Empty;
                                        int pct;
                                        string sub;
                                        if (totalBytes > 0)
                                        {
                                            pct = Math.Max(2, Math.Min(96, 2 + (int)((downloaded * 94L) / totalBytes)));
                                            sub = "Đã tải " + SafePaths.FormatBytes(downloaded) + " / " + SafePaths.FormatBytes(totalBytes);
                                        }
                                        else
                                        {
                                            pct = Math.Max(5, Math.Min(92, 5 + (int)((downloaded / 524288L) % 88L)));
                                            sub = "Đã tải " + SafePaths.FormatBytes(downloaded) + "...";
                                        }
                                        pushProgress(pct, sub, speedLabel);
                                    }
                                }
                            }

                            ct.ThrowIfCancellationRequested();
                            if (downloaded < MinInstallerDownloadBytes)
                            {
                                throw new InvalidDataException("File tải về quá nhỏ, có thể bị gián đoạn.");
                            }
                            if (totalBytes > 0 && downloaded != totalBytes)
                            {
                                throw new IOException("Tải chưa đủ dung lượng (" + SafePaths.FormatBytes(downloaded) + " / " + SafePaths.FormatBytes(totalBytes) + ").");
                            }
                        }

                        pushProgress(97, "Đang kiểm tra toàn vẹn SHA-256 bộ cài mới...", string.Empty);
                        using (var checkFs = new FileStream(partPath, FileMode.Open, FileAccess.Read, FileShare.Read))
                        {
                            int b0 = checkFs.ReadByte();
                            int b1 = checkFs.ReadByte();
                            if (b0 != 0x4D || b1 != 0x5A)
                            {
                                throw new InvalidDataException("File tải về không phải tệp thực thi Windows (.exe) hợp lệ.");
                            }
                        }

                        string actualSha256 = SafePaths.ComputeSha256(partPath);
                        if (!SafePaths.ConstantTimeHexEquals(actualSha256, expectedSha256))
                        {
                            AppendLog("[error] SHA-256 không khớp! Mong đợi=" + expectedSha256 + " Thực tế=" + actualSha256);
                            throw new InvalidDataException("Mã kiểm tra SHA-256 không khớp — đã huỷ và xoá file tải lỗi.");
                        }

                        SafePaths.AtomicMove(partPath, destExePath);
                        movedToDest = true;
                        AppendLog("[update] Xác thực SHA-256 thành công: " + destExePath);
                    }
                }
                catch (OperationCanceledException)
                {
                    err = new OperationCanceledException("Người dùng đã hủy tải bản cập nhật.");
                }
                catch (Exception ex)
                {
                    if (ct.IsCancellationRequested)
                    {
                        err = new OperationCanceledException("Người dùng đã hủy tải bản cập nhật.");
                    }
                    else
                    {
                        err = ex;
                    }
                }
                finally
                {
                    if (File.Exists(partPath))
                    {
                        try { File.Delete(partPath); } catch { }
                    }
                    if (err != null && movedToDest && File.Exists(destExePath))
                    {
                        try { File.Delete(destExePath); } catch { }
                    }
                }

                try
                {
                    if (!IsDisposed && IsHandleCreated)
                    {
                        BeginInvoke((Action)delegate
                        {
                            _animTimer.Stop();
                            _isDownloadingUpdate = false;
                            if (_cts != null) { _cts.Dispose(); _cts = null; }

                            if (err is OperationCanceledException)
                            {
                                AppendLog("[update] Đã hủy tải bản cập nhật.");
                                RefreshInstallState();
                                _statusSubtitle = "Đã hủy tải bản cập nhật theo yêu cầu.";
                                Invalidate();
                                return;
                            }

                            if (err != null)
                            {
                                AppendLog("[update] " + err.Message);
                                RefreshInstallState();
                                _statusSubtitle = "Tải bản cập nhật thất bại. Bấm Cập nhật để thử lại.";
                                Invalidate();
                                return;
                            }

                            _progressPercent = 100;
                            _statusTitle = "Tải xong • Đang mở bộ cài mới...";
                            _statusSubtitle = Path.GetFileName(destExePath);
                            _speedBadge = string.Empty;
                            Invalidate();

                            try
                            {
                                Process.Start(new ProcessStartInfo(destExePath)
                                {
                                    UseShellExecute = true,
                                    WorkingDirectory = Path.GetDirectoryName(destExePath)
                                });
                                Close();
                            }
                            catch (Exception launchEx)
                            {
                                FallbackToDownloadPage(
                                    "Đã tải & xác thực bộ cài mới nhưng không thể tự khởi chạy (" + launchEx.Message + ").",
                                    true);
                            }
                        });
                    }
                }
                catch { }
            });
        }

        internal void StartInstallOrUpdate(bool isRepair)
        {
            if (_cts != null) return;

            _cts = new CancellationTokenSource();
            _state = LauncherPrimaryState.Busy;
            _progressPercent = 2;
            _statusTitle = isRepair ? "Đang kiểm tra & sửa lỗi gói game..." : (_payloadUpdateNeeded ? "Đang cập nhật BowCobble VN..." : "Đang cài đặt BowCobble VN...");
            _statusSubtitle = "Đang xác thực chữ ký gói dữ liệu (SHA-256)...";
            _speedBadge = string.Empty;
            _animTimer.Start();
            Invalidate();

            var opts = new InstallOptions
            {
                MinecraftDir = _minecraftDir,
                RamGb = _ramGb,
                Preset = _preset,
                LauncherMode = _launcherMode,
                ServerIp = _serverIp,
                InstallHdResourcePacks = _installHdPacks,
                InstallShaders = _installShaders,
                AddServer = _addServer,
                InstallDatapacks = _installDatapacks,
                OfflineOnly = false
            };

            CancellationToken ct = _cts.Token;
            bool makeShortcut = _createDesktopShortcut;

            Task.Run(delegate
            {
                InstallResult res = null;
                Exception err = null;
                try
                {
                    res = InstallEngine.InstallOrUpdate(
                        _exePath,
                        opts,
                        delegate(InstallProgress p)
                        {
                            try
                            {
                                if (IsDisposed || !IsHandleCreated) return;
                                BeginInvoke((Action)delegate
                                {
                                    _progressPercent = Math.Max(0, Math.Min(100, p.Percent));
                                    if (!string.IsNullOrWhiteSpace(p.StatusText))
                                    {
                                        _statusSubtitle = p.StatusText;
                                    }
                                    _speedBadge = p.SpeedMbps > 0.05
                                        ? (p.SpeedMbps.ToString("0.0") + " MB/s")
                                        : (p.TotalFiles > 0 ? (p.CompletedFiles + "/" + p.TotalFiles) : string.Empty);
                                    Invalidate(new Rectangle(0, WinH - DockH, WinW, DockH));
                                });
                            }
                            catch { }
                        },
                        AppendLog,
                        ct);
                }
                catch (OperationCanceledException)
                {
                    err = new OperationCanceledException("Người dùng đã hủy cài đặt.");
                }
                catch (Exception ex)
                {
                    err = ex;
                }

                if (res != null && res.Success && makeShortcut)
                {
                    TryCreateDesktopShortcut(_exePath);
                }

                try
                {
                    if (!IsDisposed && IsHandleCreated)
                    {
                        BeginInvoke((Action)delegate
                        {
                            _animTimer.Stop();
                            if (_cts != null) { _cts.Dispose(); _cts = null; }
                            _sysInfo = SystemDetector.Inspect(_minecraftDir);

                            if (err is OperationCanceledException)
                            {
                                RefreshInstallState();
                                _statusSubtitle = "Đã hủy cài đặt theo yêu cầu.";
                                Invalidate();
                            }
                            else if (err != null || res == null || !res.Success)
                            {
                                string msg = err != null ? err.Message : (res != null ? res.ErrorMessage : "Lỗi không xác định.");
                                AppendLog("[error] " + msg);
                                RefreshInstallState();
                                _statusTitle = "Cài đặt chưa hoàn tất";
                                _statusSubtitle = msg;
                                Invalidate();
                                MessageBox.Show(this, msg + "\n\nBạn có thể mở nút bánh răng (⚙) → Xem Log để xem chi tiết.",
                                    "CobbleVN Launcher", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            }
                            else
                            {
                                _payloadUpdateNeeded = false;
                                _remoteRpUpdateNeeded = false;
                                RefreshInstallState();
                                StartBackgroundUpdateCheck();
                                if (_state == LauncherPrimaryState.ReadyToPlay)
                                {
                                    _statusTitle = "Cài đặt hoàn tất  •  Sẵn sàng vào game!";
                                    _statusSubtitle = "Bấm nút CHƠI NGAY màu xanh để mở Minecraft.";
                                    Invalidate();
                                }
                            }
                        });
                    }
                }
                catch { }
            });
        }

        private void LaunchMinecraftClient()
        {
            // Ưu tiên chọn sẵn hồ sơ CobbleVN trong launcher_profiles.json
            TrySelectCobbleVnProfile(_minecraftDir);

            // 1. Kiểm tra Official Minecraft Launcher (Win32 / XboxGames)
            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string progFiles86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);

            var exeCandidates = new List<string>
            {
                Path.Combine(progFiles86, @"Minecraft Launcher\MinecraftLauncher.exe"),
                Path.Combine(progFiles, @"Minecraft Launcher\MinecraftLauncher.exe"),
                @"C:\XboxGames\Minecraft Launcher\Content\Minecraft.exe",
                Path.Combine(_minecraftDir, "TLauncher.exe"),
                Path.Combine(appData, @".tlauncher\TLauncher.exe"),
                Path.Combine(desktop, "TLauncher.exe"),
                Path.Combine(localApp, @"Programs\PrismLauncher\prismlauncher.exe"),
                Path.Combine(progFiles, @"PrismLauncher\prismlauncher.exe")
            };

            // Nếu người chơi dùng Microsoft Store Minecraft Launcher (UWP)
            string uwpPkg = Path.Combine(localApp, @"Packages\Microsoft.4297127D64EC6_8wekyb3d8bbwe");
            if (Directory.Exists(uwpPkg))
            {
                try
                {
                    Process.Start(new ProcessStartInfo("explorer.exe", @"shell:AppsFolder\Microsoft.4297127D64EC6_8wekyb3d8bbwe!Minecraft")
                    {
                        UseShellExecute = true
                    });
                    _statusSubtitle = "Đang mở Minecraft Launcher — chọn hồ sơ CobbleVN · Vĩnh Hà!";
                    Invalidate(new Rectangle(0, WinH - DockH, WinW, DockH));
                    return;
                }
                catch { }
            }

            for (int i = 0; i < exeCandidates.Count; i++)
            {
                string cand = exeCandidates[i];
                if (!File.Exists(cand)) continue;
                try
                {
                    Process.Start(new ProcessStartInfo(cand) { UseShellExecute = true });
                    _statusSubtitle = "Đang mở " + Path.GetFileNameWithoutExtension(cand) + " — chọn phiên bản CobbleVN-1.21.1!";
                    Invalidate(new Rectangle(0, WinH - DockH, WinW, DockH));
                    return;
                }
                catch { }
            }

            // Chưa cài Minecraft Launcher / TLauncher trên máy
            DialogResult dr = MessageBox.Show(
                this,
                "Gói mod CobbleVN đã cài xong hoàn toàn!\n\n" +
                "Tuy nhiên máy bạn chưa tìm thấy Minecraft Launcher (hoặc TLauncher).\n" +
                "• Tài khoản bản quyền: tải Minecraft Launcher chính chủ.\n" +
                "• Tài khoản thường: mở TLauncher và chọn phiên bản CobbleVN-1.21.1.\n\n" +
                "Mở trang hướng dẫn tải trên Website CobbleVN ngay?",
                "Chơi CobbleVN · Vĩnh Hà",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Information);
            if (dr == DialogResult.Yes)
            {
                OpenSafeUrl(_websiteUrl.TrimEnd('/') + "/download");
            }
        }

        private static void TrySelectCobbleVnProfile(string mcDir)
        {
            try
            {
                string lp = Path.Combine(mcDir, "launcher_profiles.json");
                if (!File.Exists(lp)) return;
                var doc = JsonUtil.ParseObject(File.ReadAllText(lp, Encoding.UTF8));
                doc["selectedProfile"] = InstallEngine.ProfileKey;
                SafePaths.WriteUtf8NoBomAtomic(lp, JsonUtil.SerializePretty(doc));
            }
            catch { }
        }

        private static void TryCreateDesktopShortcut(string targetExe)
        {
            try
            {
                string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                if (string.IsNullOrWhiteSpace(desktop) || !Directory.Exists(desktop)) return;
                string lnkPath = Path.Combine(desktop, "CobbleVN Launcher.lnk");
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                object shell = Activator.CreateInstance(shellType);
                try
                {
                    object sc = shellType.InvokeMember("CreateShortcut",
                        System.Reflection.BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
                    Type scType = sc.GetType();
                    scType.InvokeMember("TargetPath", System.Reflection.BindingFlags.SetProperty, null, sc, new object[] { targetExe });
                    scType.InvokeMember("WorkingDirectory", System.Reflection.BindingFlags.SetProperty, null, sc, new object[] { Path.GetDirectoryName(targetExe) });
                    scType.InvokeMember("Description", System.Reflection.BindingFlags.SetProperty, null, sc, new object[] { "CobbleVN · Vĩnh Hà Launcher" });
                    scType.InvokeMember("IconLocation", System.Reflection.BindingFlags.SetProperty, null, sc, new object[] { targetExe + ",0" });
                    scType.InvokeMember("Save", System.Reflection.BindingFlags.InvokeMethod, null, sc, null);
                }
                finally
                {
                    try { Marshal.FinalReleaseComObject(shell); } catch { }
                }
            }
            catch { }
        }

        // ==================== MODAL CÀI ĐẶT NÂNG CAO (ẨN SAU NÚT BÁNH RĂNG) ====================

        private void OpenSettingsDialog()
        {
            if (_state == LauncherPrimaryState.Busy) return;

            using (var dlg = new SettingsDialog(
                _exePath,
                _manifest,
                _sysInfo,
                _minecraftDir,
                _ramGb,
                _preset,
                _launcherMode,
                _serverIp,
                _installHdPacks,
                _installShaders,
                _addServer,
                _createDesktopShortcut,
                GetLogSnapshot(),
                delegate { StartInstallOrUpdate(true); },
                delegate
                {
                    _sysInfo = SystemDetector.Inspect(_minecraftDir);
                    RefreshInstallState();
                },
                AppendLog))
            {
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    bool ipChanged = !string.Equals(_serverIp, dlg.ServerIp, StringComparison.OrdinalIgnoreCase);
                    bool dirChanged = !string.Equals(_minecraftDir, dlg.MinecraftDir, StringComparison.OrdinalIgnoreCase);
                    _minecraftDir = dlg.MinecraftDir;
                    _ramGb = dlg.RamGb;
                    _preset = dlg.Preset;
                    _launcherMode = dlg.LauncherMode;
                    _serverIp = dlg.ServerIp;
                    _installHdPacks = dlg.InstallHdPacks;
                    _installShaders = dlg.InstallShaders;
                    _addServer = dlg.AddServer;
                    _createDesktopShortcut = dlg.CreateDesktopShortcut;
                    _sysInfo = SystemDetector.Inspect(_minecraftDir);
                    if (dirChanged)
                    {
                        _remoteInstallerUpdateNeeded = false;
                        _remoteRpUpdateNeeded = false;
                        _remoteRpSha256 = string.Empty;
                        _remoteDownloadUrl = string.Empty;
                        _remoteExternalUrl = string.Empty;
                        _remoteDownloadSha256 = string.Empty;
                        _remoteDownloadSha256Invalid = false;
                    }
                    RefreshInstallState();
                    if (ipChanged) StartBackgroundServerPing();
                    if (dirChanged) { _packChecked = false; StartBackgroundUpdateCheck(); }
                }
            }
        }

        private void AppendLog(string line)
        {
            if (string.IsNullOrEmpty(line)) return;
            lock (_logBuffer)
            {
                _logBuffer.Append('[').Append(DateTime.Now.ToString("HH:mm:ss")).Append("] ").AppendLine(line);
                if (_logBuffer.Length > 40000)
                {
                    _logBuffer.Remove(0, _logBuffer.Length - 32000);
                }
            }
        }

        private string GetLogSnapshot()
        {
            lock (_logBuffer) { return _logBuffer.ToString(); }
        }

        private void OnLauncherClosing(object sender, FormClosingEventArgs e)
        {
            if (_cts != null)
            {
                string closePrompt = _isDownloadingUpdate
                    ? "Đang tải bản cập nhật. Bạn có chắc muốn hủy và thoát?"
                    : "Đang cài đặt gói game. Bạn có chắc muốn hủy và thoát?";
                var r = MessageBox.Show(this, closePrompt,
                    "CobbleVN Launcher", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
                if (r != DialogResult.Yes)
                {
                    e.Cancel = true;
                    return;
                }
                try { _cts.Cancel(); } catch { }
                if (_updatingPack) e.Cancel = true;
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (_copyTimer != null) _copyTimer.Dispose();
                _updateTimer.Dispose();
                if (_animTimer != null) _animTimer.Dispose();
                if (_tooltip != null) _tooltip.Dispose();
                if (_renderedBgCache != null) _renderedBgCache.Dispose();
                if (_heroBitmap != null) _heroBitmap.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    /// <summary>
    /// Hộp thoại Cài đặt nâng cao gọn sạch (chỉ mở khi người chơi bấm nút bánh răng ⚙).
    /// </summary>
    internal sealed class SettingsDialog : Form
    {
        private static readonly Color Bg = Color.FromArgb(13, 19, 36);
        private static readonly Color CardBg = Color.FromArgb(20, 29, 52);
        private static readonly Color InputBg = Color.FromArgb(11, 16, 30);
        private static readonly Color BorderCol = Color.FromArgb(52, 72, 108);
        private static readonly Color Gold = Color.FromArgb(250, 204, 21);
        private static readonly Color Sky = Color.FromArgb(56, 189, 248);
        private static readonly Color Emerald = Color.FromArgb(52, 211, 153);
        private static readonly Color TextWhite = Color.FromArgb(248, 250, 252);
        private static readonly Color TextSub = Color.FromArgb(148, 163, 184);

        public string MinecraftDir { get; private set; }
        public int RamGb { get; private set; }
        public InstallPreset Preset { get; private set; }
        public LauncherMode LauncherMode { get; private set; }
        public string ServerIp { get; private set; }
        public bool InstallHdPacks { get; private set; }
        public bool InstallShaders { get; private set; }
        public bool AddServer { get; private set; }
        public bool CreateDesktopShortcut { get; private set; }

        private readonly TextBox _txtDir;
        private readonly TextBox _txtIp;
        private readonly ComboBox _cboPreset;
        private readonly ComboBox _cboRam;
        private readonly ComboBox _cboMode;
        private readonly CheckBox _chkHd;
        private readonly CheckBox _chkShader;
        private readonly CheckBox _chkServer;
        private readonly CheckBox _chkShortcut;

        public SettingsDialog(
            string exePath,
            PayloadManifest manifest,
            SystemInfoSnapshot sysInfo,
            string mcDir,
            int ramGb,
            InstallPreset preset,
            LauncherMode mode,
            string serverIp,
            bool hdPacks,
            bool shaders,
            bool addServer,
            bool createShortcut,
            string logText,
            Action triggerRepair,
            Action onStateChanged,
            Action<string> appendLog)
        {
            MinecraftDir = mcDir;
            RamGb = ramGb;
            Preset = preset;
            LauncherMode = mode;
            ServerIp = serverIp;
            InstallHdPacks = hdPacks;
            InstallShaders = shaders;
            AddServer = addServer;
            CreateDesktopShortcut = createShortcut;

            Text = "Cài đặt nâng cao — BowCobble VN";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            StartPosition = FormStartPosition.CenterParent;
            ClientSize = new Size(560, 444);
            AutoScaleMode = AutoScaleMode.None;
            BackColor = Bg;
            ForeColor = TextWhite;
            Font = new Font("Segoe UI", 9.2f);

            int pad = 22;
            int y = 18;

            // Thanh thông số máy tóm gọn
            string sysLine = string.Format("RAM máy: {0:0} GB   •   Java 21: {1}   •   Gói: {2}",
                sysInfo != null ? sysInfo.TotalRamGb : 0,
                (sysInfo != null && sysInfo.HasJava21) ? "Đã có" : "Chưa thấy",
                (manifest != null && string.Equals(manifest.Mode, "offline", StringComparison.OrdinalIgnoreCase)) ? "Full Offline" : "Smart");

            var lblSys = new Label
            {
                Text = sysLine,
                ForeColor = (sysInfo != null && sysInfo.HasJava21) ? Emerald : Gold,
                BackColor = CardBg,
                Font = new Font("Segoe UI", 8.8f, FontStyle.Bold),
                TextAlign = ContentAlignment.MiddleCenter,
                Bounds = new Rectangle(pad, y, 516, 30)
            };
            Controls.Add(lblSys);
            y += 44;

            // Thư mục .minecraft
            Controls.Add(MakeLabel("Thư mục Minecraft (.minecraft)", pad, y));
            y += 22;
            _txtDir = new TextBox
            {
                Text = mcDir,
                BackColor = InputBg,
                ForeColor = TextWhite,
                BorderStyle = BorderStyle.FixedSingle,
                Bounds = new Rectangle(pad, y, 424, 28)
            };
            var btnBrowse = MakeFlatBtn("Chọn...", pad + 432, y - 1, 84, 28, CardBg, TextWhite);
            btnBrowse.Click += delegate
            {
                using (var fbd = new FolderBrowserDialog { SelectedPath = _txtDir.Text, Description = "Chọn thư mục .minecraft" })
                {
                    if (fbd.ShowDialog(this) == DialogResult.OK) _txtDir.Text = fbd.SelectedPath;
                }
            };
            Controls.Add(_txtDir);
            Controls.Add(btnBrowse);
            y += 42;

            // Đồ họa + RAM (2 cột)
            Controls.Add(MakeLabel("Cấu hình đồ họa", pad, y));
            Controls.Add(MakeLabel("RAM cấp cho game", pad + 272, y));
            y += 22;
            _cboPreset = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = InputBg,
                ForeColor = TextWhite,
                FlatStyle = FlatStyle.Flat,
                Bounds = new Rectangle(pad, y, 250, 28)
            };
            _cboPreset.Items.AddRange(new object[]
            {
                "Đầy đủ + Shader (Máy mạnh)",
                "Mượt chuẩn 60 FPS (Khuyên dùng)",
                "Siêu nhẹ (Máy yếu)"
            });
            _cboPreset.SelectedIndex = preset == InstallPreset.Full ? 0 : (preset == InstallPreset.Lite ? 2 : 1);
            _cboPreset.SelectedIndexChanged += delegate
            {
                if (_cboPreset.SelectedIndex == 0) { _chkHd.Checked = true; _chkShader.Checked = true; }
                else if (_cboPreset.SelectedIndex == 1) { _chkHd.Checked = true; _chkShader.Checked = false; }
                else { _chkHd.Checked = false; _chkShader.Checked = false; }
            };

            _cboRam = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = InputBg,
                ForeColor = TextWhite,
                FlatStyle = FlatStyle.Flat,
                Bounds = new Rectangle(pad + 272, y, 244, 28)
            };
            int[] ramChoices = new[] { 3, 4, 6, 8, 10, 12 };
            int selRamIdx = 1;
            for (int i = 0; i < ramChoices.Length; i++)
            {
                _cboRam.Items.Add(ramChoices[i] + " GB" + (ramChoices[i] == 4 ? " (Khuyên dùng)" : string.Empty));
                if (ramChoices[i] == ramGb) selRamIdx = i;
            }
            _cboRam.SelectedIndex = selRamIdx;
            Controls.Add(_cboPreset);
            Controls.Add(_cboRam);
            y += 42;

            // Chế độ Launcher + IP Server
            Controls.Add(MakeLabel("Chế độ cài Launcher", pad, y));
            Controls.Add(MakeLabel("Địa chỉ IP server", pad + 272, y));
            y += 22;
            _cboMode = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = InputBg,
                ForeColor = TextWhite,
                FlatStyle = FlatStyle.Flat,
                Bounds = new Rectangle(pad, y, 250, 28)
            };
            _cboMode.Items.Add("Tự động tách thư mục (An toàn)");
            _cboMode.Items.Add("Đồng bộ .minecraft\\mods (TLauncher)");
            _cboMode.SelectedIndex = mode == LauncherMode.TLauncherMirror ? 1 : 0;

            _txtIp = new TextBox
            {
                Text = serverIp,
                BackColor = InputBg,
                ForeColor = TextWhite,
                BorderStyle = BorderStyle.FixedSingle,
                Bounds = new Rectangle(pad + 272, y, 244, 28)
            };
            Controls.Add(_cboMode);
            Controls.Add(_txtIp);
            y += 44;

            // 4 Checkbox gọn 2x2
            _chkHd = MakeCheck("Bật gói đồ họa HD CobbleVN", hdPacks, pad, y, 250);
            _chkShader = MakeCheck("Bật Shader (Complementary)", shaders, pad + 272, y, 244);
            y += 28;
            _chkServer = MakeCheck("Tự thêm server vào Multiplayer", addServer, pad, y, 250);
            _chkShortcut = MakeCheck("Tạo lối tắt ngoài Desktop", createShortcut, pad + 272, y, 244);
            Controls.AddRange(new Control[] { _chkHd, _chkShader, _chkServer, _chkShortcut });
            y += 40;

            // Hàng công cụ bảo trì
            Controls.Add(MakeLabel("Công cụ bảo trì", pad, y));
            y += 24;
            var btnRepair = MakeFlatBtn("Sửa lỗi / Cài lại", pad, y, 126, 34, CardBg, Sky);
            btnRepair.Click += delegate
            {
                SaveFields(ramChoices);
                DialogResult = DialogResult.OK;
                Close();
                if (triggerRepair != null) triggerRepair();
            };

            var btnFolder = MakeFlatBtn("Mở thư mục game", pad + 134, y, 132, 34, CardBg, TextWhite);
            btnFolder.Click += delegate
            {
                string verId = manifest != null && !string.IsNullOrWhiteSpace(manifest.VersionId) ? manifest.VersionId : InstallEngine.DefaultVersionId;
                string target = Path.Combine(_txtDir.Text.Trim(), "versions", verId);
                if (!Directory.Exists(target)) target = _txtDir.Text.Trim();
                if (Directory.Exists(target))
                {
                    try { Process.Start(new ProcessStartInfo("explorer.exe", target) { UseShellExecute = true }); } catch { }
                }
            };

            var btnLog = MakeFlatBtn("Xem Log", pad + 274, y, 98, 34, CardBg, TextSub);
            btnLog.Click += delegate
            {
                using (var lf = new Form
                {
                    Text = "Nhật ký BowCobble VN Setup",
                    Size = new Size(640, 380),
                    StartPosition = FormStartPosition.CenterParent,
                    BackColor = Bg,
                    ForeColor = TextWhite
                })
                {
                    var tb = new TextBox
                    {
                        Multiline = true,
                        ReadOnly = true,
                        ScrollBars = ScrollBars.Vertical,
                        Dock = DockStyle.Fill,
                        BackColor = InputBg,
                        ForeColor = TextWhite,
                        Font = new Font("Consolas", 8.8f),
                        Text = string.IsNullOrWhiteSpace(logText) ? "(Chưa có nhật ký cài đặt trong phiên này.)" : logText
                    };
                    lf.Controls.Add(tb);
                    lf.ShowDialog(this);
                }
            };

            var btnUninstall = MakeFlatBtn("Gỡ cài đặt", pad + 380, y, 136, 34, Color.FromArgb(65, 22, 34), Color.FromArgb(252, 165, 165));
            btnUninstall.Click += delegate
            {
                var confirm = MessageBox.Show(this,
                    "Gỡ bỏ phiên bản CobbleVN-1.21.1 và khôi phục hồ sơ launcher cũ?",
                    "Xác nhận gỡ cài đặt", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                if (confirm != DialogResult.Yes) return;
                try
                {
                    InstallEngine.Uninstall(_txtDir.Text.Trim(), appendLog);
                    if (onStateChanged != null) onStateChanged();
                    MessageBox.Show(this, "Đã gỡ CobbleVN và khôi phục sạch sẽ!", "Hoàn tất", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                catch (Exception ex)
                {
                    MessageBox.Show(this, "Lỗi khi gỡ: " + ex.Message, "Lỗi", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
            };
            Controls.AddRange(new Control[] { btnRepair, btnFolder, btnLog, btnUninstall });
            y += 56;

            // Lưu / Đóng
            var btnCancel = MakeFlatBtn("Đóng", pad + 298, y, 102, 36, CardBg, TextSub);
            btnCancel.Click += delegate { DialogResult = DialogResult.Cancel; Close(); };

            var btnSave = MakeFlatBtn("Lưu cài đặt", pad + 408, y, 108, 36, Gold, Color.FromArgb(12, 18, 34));
            btnSave.Font = new Font("Segoe UI", 9.3f, FontStyle.Bold);
            btnSave.Click += delegate
            {
                SaveFields(ramChoices);
                DialogResult = DialogResult.OK;
                Close();
            };
            Controls.Add(btnCancel);
            Controls.Add(btnSave);
            AcceptButton = btnSave;
            CancelButton = btnCancel;
        }

        private void SaveFields(int[] ramChoices)
        {
            string d = _txtDir.Text.Trim();
            if (!string.IsNullOrWhiteSpace(d)) MinecraftDir = d;
            int rIdx = _cboRam.SelectedIndex;
            RamGb = (rIdx >= 0 && rIdx < ramChoices.Length) ? ramChoices[rIdx] : 4;
            Preset = _cboPreset.SelectedIndex == 0 ? InstallPreset.Full : (_cboPreset.SelectedIndex == 2 ? InstallPreset.Lite : InstallPreset.Smooth);
            LauncherMode = _cboMode.SelectedIndex == 1 ? LauncherMode.TLauncherMirror : LauncherMode.AutoIsolated;
            string ip = _txtIp.Text.Trim();
            ServerIp = string.IsNullOrWhiteSpace(ip) ? "play.bowcobble.io.vn:25568" : ip;
            InstallHdPacks = _chkHd.Checked;
            InstallShaders = _chkShader.Checked;
            AddServer = _chkServer.Checked;
            CreateDesktopShortcut = _chkShortcut.Checked;
        }

        private static Label MakeLabel(string text, int x, int y)
        {
            return new Label
            {
                Text = text,
                ForeColor = TextSub,
                Font = new Font("Segoe UI", 8.5f, FontStyle.Bold),
                AutoSize = true,
                Location = new Point(x, y)
            };
        }

        private static CheckBox MakeCheck(string text, bool isChecked, int x, int y, int w)
        {
            return new CheckBox
            {
                Text = text,
                Checked = isChecked,
                ForeColor = TextWhite,
                Bounds = new Rectangle(x, y, w, 24)
            };
        }

        private static Button MakeFlatBtn(string text, int x, int y, int w, int h, Color bg, Color fg)
        {
            var b = new Button
            {
                Text = text,
                Bounds = new Rectangle(x, y, w, h),
                FlatStyle = FlatStyle.Flat,
                BackColor = bg,
                ForeColor = fg,
                Cursor = Cursors.Hand
            };
            b.FlatAppearance.BorderColor = BorderCol;
            b.FlatAppearance.BorderSize = 1;
            return b;
        }
    }
}
