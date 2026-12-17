using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Text;

namespace CobbleVN.Installer
{
    /// <summary>
    /// Read-only seekable stream sliced over [offset, offset + length) of an underlying stream.
    /// Allows opening 600 MB+ appended ZIP payloads with &lt; 2 MB RAM.
    /// </summary>
    internal sealed class SubStream : Stream
    {
        private readonly Stream _inner;
        private readonly long _offset;
        private readonly long _length;
        private long _position;

        public SubStream(Stream inner, long offset, long length)
        {
            if (inner == null) throw new ArgumentNullException("inner");
            if (!inner.CanRead || !inner.CanSeek)
            {
                throw new ArgumentException("Stream gốc phải hỗ trợ đọc và seek.", "inner");
            }
            if (offset < 0 || length < 0 || offset + length > inner.Length)
            {
                throw new ArgumentOutOfRangeException("length", "Phạm vi payload vượt quá kích thước file.");
            }
            _inner = inner;
            _offset = offset;
            _length = length;
            _position = 0;
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return true; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return _length; } }

        public override long Position
        {
            get { return _position; }
            set { Seek(value, SeekOrigin.Begin); }
        }

        public override void Flush() { }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (_position >= _length || count <= 0)
            {
                return 0;
            }
            long remaining = _length - _position;
            int toRead = count > remaining ? (int)remaining : count;
            _inner.Seek(_offset + _position, SeekOrigin.Begin);
            int read = _inner.Read(buffer, offset, toRead);
            _position += read;
            return read;
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            long target;
            switch (origin)
            {
                case SeekOrigin.Begin:
                    target = offset;
                    break;
                case SeekOrigin.Current:
                    target = _position + offset;
                    break;
                case SeekOrigin.End:
                    target = _length + offset;
                    break;
                default:
                    throw new ArgumentOutOfRangeException("origin");
            }
            if (target < 0)
            {
                throw new IOException("Không thể seek trước đầu payload.");
            }
            _position = target;
            return _position;
        }

        public override void SetLength(long value)
        {
            throw new NotSupportedException();
        }

        public override void Write(byte[] buffer, int offset, int count)
        {
            throw new NotSupportedException();
        }
    }

    internal sealed class PayloadManifest
    {
        public string Version { get; set; }
        public string McVersion { get; set; }
        public string FabricLoader { get; set; }
        public string CobblemonVersion { get; set; }
        public string VersionId { get; set; }
        public string ServerName { get; set; }
        public string ServerIp { get; set; }
        public string DiscordUrl { get; set; }
        public string WebsiteUrl { get; set; }
        public string UpdateApiUrl { get; set; }
        public string HeroBgEntry { get; set; }
        public string Mode { get; set; }
        public string MrpackEntry { get; set; }
        public string ShaderPack { get; set; }
        public string CobbleVnResourcePackSha1 { get; set; }
        public string CobbleVnResourcePackSha256 { get; set; }
        public string BuiltAtUtc { get; set; }
        public int TotalMrpackFiles { get; set; }
        public int BundledMrpackFiles { get; set; }
        public int RemoteMrpackFiles { get; set; }
        public int ExtrasCount { get; set; }
        public int DatapackCount { get; set; }
        public long TotalMrpackBytes { get; set; }
        public List<string> HdResourcePacks { get; set; }
        public List<string> ResourcePackOrder { get; set; }
        public string RawJson { get; set; }
    }

    internal sealed class PayloadReader : IDisposable
    {
        public const int TrailerSize = 56; // 8 magic + 8 offset + 8 length + 32 sha256
        private static readonly byte[] Magic = Encoding.ASCII.GetBytes("CVNPACK1");

        private FileStream _fileStream;
        private SubStream _subStream;
        private ZipArchive _archive;

        public long PayloadOffset { get; private set; }
        public long PayloadLength { get; private set; }
        public string PayloadSha256 { get; private set; }
        public PayloadManifest Manifest { get; private set; }
        public ZipArchive Archive { get { return _archive; } }

        private PayloadReader() { }

        public static PayloadReader OpenAndVerify(string exePath, bool verifyChecksum)
        {
            var reader = new PayloadReader();
            try
            {
                reader._fileStream = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.Read, 131072);
                long fileLen = reader._fileStream.Length;
                if (fileLen < TrailerSize + 22)
                {
                    throw new InvalidDataException("File cài đặt không chứa payload CVNPACK1 (kích thước quá nhỏ).");
                }

                byte[] trailer = new byte[TrailerSize];
                reader._fileStream.Seek(fileLen - TrailerSize, SeekOrigin.Begin);
                int got = 0;
                while (got < TrailerSize)
                {
                    int r = reader._fileStream.Read(trailer, got, TrailerSize - got);
                    if (r <= 0)
                    {
                        throw new EndOfStreamException("Không đọc đủ 56 byte trailer CVNPACK1.");
                    }
                    got += r;
                }

                for (int i = 0; i < 8; i++)
                {
                    if (trailer[i] != Magic[i])
                    {
                        throw new InvalidDataException("Thiếu chữ ký payload CVNPACK1 — file có thể chưa đóng gói hoặc bị lỗi.");
                    }
                }

                ulong uOffset = ReadUInt64LE(trailer, 8);
                ulong uLength = ReadUInt64LE(trailer, 16);
                ulong uFileBody = (ulong)(fileLen - TrailerSize);

                if (uOffset == 0 || uLength < 22 || uOffset > uFileBody || uLength > uFileBody - uOffset || uOffset + uLength != uFileBody)
                {
                    throw new InvalidDataException("Thông số offset/length trong trailer CVNPACK1 không khớp kích thước file.");
                }

                byte[] expectedSha256 = new byte[32];
                Buffer.BlockCopy(trailer, 24, expectedSha256, 0, 32);

                reader.PayloadOffset = (long)uOffset;
                reader.PayloadLength = (long)uLength;
                reader.PayloadSha256 = SafePaths.ToLowerHex(expectedSha256);

                if (verifyChecksum)
                {
                    byte[] actualSha256 = SafePaths.ComputeSha256Slice(reader._fileStream, reader.PayloadOffset, reader.PayloadLength);
                    if (!SafePaths.ConstantTimeEquals(expectedSha256, actualSha256))
                    {
                        throw new InvalidDataException(
                            "Kiểm tra SHA-256 payload thất bại! File cài đặt có thể bị tải thiếu hoặc chỉnh sửa.\n" +
                            "Mong đợi: " + reader.PayloadSha256 + "\n" +
                            "Thực tế:  " + SafePaths.ToLowerHex(actualSha256));
                    }
                }

                reader._subStream = new SubStream(reader._fileStream, reader.PayloadOffset, reader.PayloadLength);
                reader._archive = new ZipArchive(reader._subStream, ZipArchiveMode.Read, true);

                ZipArchiveEntry manifestEntry = reader._archive.GetEntry("payload-manifest.json");
                if (manifestEntry == null)
                {
                    throw new InvalidDataException("Thiếu payload-manifest.json bên trong gói cài đặt.");
                }

                string rawJson;
                using (var es = manifestEntry.Open())
                using (var sr = new StreamReader(es, Encoding.UTF8))
                {
                    rawJson = sr.ReadToEnd();
                }

                reader.Manifest = ParseManifest(rawJson);
                return reader;
            }
            catch
            {
                reader.Dispose();
                throw;
            }
        }

        private static PayloadManifest ParseManifest(string rawJson)
        {
            var dict = JsonUtil.ParseObject(rawJson);
            return new PayloadManifest
            {
                Version = JsonUtil.GetString(dict, "version", "0.5.2"),
                McVersion = JsonUtil.GetString(dict, "mcVersion", "1.21.1"),
                FabricLoader = JsonUtil.GetString(dict, "fabricLoader", "0.20.1"),
                CobblemonVersion = JsonUtil.GetString(dict, "cobblemonVersion", "1.8.4"),
                VersionId = JsonUtil.GetString(dict, "versionId", "CobbleVN-1.21.1"),
                ServerName = JsonUtil.GetString(dict, "serverName", "CobbleVN · Vĩnh Hà"),
                ServerIp = JsonUtil.GetString(dict, "serverIp", "play.bowcobble.io.vn:25568"),
                DiscordUrl = JsonUtil.GetString(dict, "discordUrl", "https://discord.gg/7fMQn84J6D"),
                WebsiteUrl = JsonUtil.GetString(dict, "websiteUrl", "https://cobblevn.vn"),
                UpdateApiUrl = JsonUtil.GetString(dict, "updateApiUrl", string.Empty),
                HeroBgEntry = JsonUtil.GetString(dict, "heroBgEntry", "ui/hero-bg.jpg"),
                Mode = JsonUtil.GetString(dict, "mode", "smart"),
                MrpackEntry = JsonUtil.GetString(dict, "mrpackEntry", "pack/CobbleVN-client-0.5.2.mrpack"),
                ShaderPack = JsonUtil.GetString(dict, "shaderPack", "ComplementaryUnbound_r5.10.zip"),
                CobbleVnResourcePackSha1 = JsonUtil.GetString(dict, "cobbleVnResourcePackSha1", string.Empty),
                CobbleVnResourcePackSha256 = JsonUtil.GetString(dict, "cobbleVnResourcePackSha256", string.Empty),
                BuiltAtUtc = JsonUtil.GetString(dict, "builtAtUtc", string.Empty),
                TotalMrpackFiles = JsonUtil.GetInt(dict, "totalMrpackFiles", 0),
                BundledMrpackFiles = JsonUtil.GetInt(dict, "bundledMrpackFiles", 0),
                RemoteMrpackFiles = JsonUtil.GetInt(dict, "remoteMrpackFiles", 0),
                ExtrasCount = JsonUtil.GetInt(dict, "extrasCount", 0),
                DatapackCount = JsonUtil.GetInt(dict, "datapackCount", 0),
                TotalMrpackBytes = JsonUtil.GetLong(dict, "totalMrpackBytes", 0),
                HdResourcePacks = JsonUtil.GetStringList(dict, "hdResourcePacks"),
                ResourcePackOrder = JsonUtil.GetStringList(dict, "resourcePackOrder"),
                RawJson = rawJson
            };
        }

        public static void ExtractEntryAtomic(ZipArchiveEntry entry, string destPath)
        {
            string parent = Path.GetDirectoryName(destPath);
            if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
            {
                Directory.CreateDirectory(parent);
            }
            string partPath = destPath + ".part-" + Guid.NewGuid().ToString("N").Substring(0, 8);
            try
            {
                byte[] buffer = new byte[131072];
                using (var src = entry.Open())
                using (var dst = new FileStream(partPath, FileMode.Create, FileAccess.Write, FileShare.None, 131072))
                {
                    int read;
                    while ((read = src.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        dst.Write(buffer, 0, read);
                    }
                }
                SafePaths.AtomicMove(partPath, destPath);
            }
            finally
            {
                if (File.Exists(partPath))
                {
                    try { File.Delete(partPath); } catch { }
                }
            }
        }

        private static ulong ReadUInt64LE(byte[] buf, int offset)
        {
            ulong val = 0;
            for (int i = 7; i >= 0; i--)
            {
                val = (val << 8) | buf[offset + i];
            }
            return val;
        }

        public void Dispose()
        {
            if (_archive != null) { _archive.Dispose(); _archive = null; }
            if (_subStream != null) { _subStream.Dispose(); _subStream = null; }
            if (_fileStream != null) { _fileStream.Dispose(); _fileStream = null; }
        }
    }
}
