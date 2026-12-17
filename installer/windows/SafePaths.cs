using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Security;
using System.Security.Cryptography;
using System.Text;

namespace CobbleVN.Installer
{
    internal static class SafePaths
    {
        private static readonly HashSet<string> AllowedHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "cdn.modrinth.com",
            "github.com",
            "objects.githubusercontent.com"
        };

        public static string NormalizeRelativePath(string relativePath)
        {
            if (string.IsNullOrWhiteSpace(relativePath))
            {
                throw new SecurityException("Đường dẫn rỗng không hợp lệ.");
            }
            if (relativePath.IndexOf('\0') >= 0)
            {
                throw new SecurityException("Đường dẫn chứa ký tự null.");
            }

            string normalized = relativePath.Replace('\\', '/').Trim();
            while (normalized.StartsWith("./", StringComparison.Ordinal))
            {
                normalized = normalized.Substring(2);
            }
            if (normalized.StartsWith("/", StringComparison.Ordinal) ||
                normalized.IndexOf(':') >= 0)
            {
                throw new SecurityException("Từ chối đường dẫn tuyệt đối: " + relativePath);
            }

            string[] parts = normalized.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 0)
            {
                throw new SecurityException("Đường dẫn không hợp lệ: " + relativePath);
            }

            for (int i = 0; i < parts.Length; i++)
            {
                string seg = parts[i];
                if (seg == "." || seg == "..")
                {
                    throw new SecurityException("Từ chối đường dẫn thoát thư mục (Zip-Slip): " + relativePath);
                }
            }

            return string.Join("/", parts);
        }

        public static string SafeCombine(string baseDir, string relativePath)
        {
            if (string.IsNullOrWhiteSpace(baseDir))
            {
                throw new ArgumentException("Thư mục gốc rỗng.", "baseDir");
            }

            string cleanRel = NormalizeRelativePath(relativePath);
            string winRel = cleanRel.Replace('/', Path.DirectorySeparatorChar);
            if (Path.IsPathRooted(winRel))
            {
                throw new SecurityException("Từ chối đường dẫn có gốc: " + relativePath);
            }

            string fullBase = Path.GetFullPath(baseDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string fullDest = Path.GetFullPath(Path.Combine(fullBase, winRel));
            string prefix = fullBase + Path.DirectorySeparatorChar;

            if (!fullDest.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                throw new SecurityException("Từ chối đường dẫn vượt ngoài thư mục đích: " + relativePath);
            }

            return fullDest;
        }

        public static bool IsAllowedDownloadHost(string host)
        {
            return !string.IsNullOrWhiteSpace(host) && AllowedHosts.Contains(host.Trim());
        }

        public static bool IsAllowedDownloadUrl(string rawUrl)
        {
            Uri uri;
            if (!TryParseSafeHttpsUri(rawUrl, out uri))
            {
                return false;
            }
            return AllowedHosts.Contains(uri.Host);
        }

        public static bool TryParseSafeHttpsUri(string rawUrl, out Uri uri)
        {
            uri = null;
            if (string.IsNullOrWhiteSpace(rawUrl))
            {
                return false;
            }
            string trimmed = rawUrl.Trim();
            if (trimmed.Length == 0 || trimmed.Length > 2048)
            {
                return false;
            }
            for (int i = 0; i < trimmed.Length; i++)
            {
                if (trimmed[i] <= 32)
                {
                    return false;
                }
            }
            Uri parsed;
            if (!Uri.TryCreate(trimmed, UriKind.Absolute, out parsed))
            {
                return false;
            }
            if (!IsSafeHttpsUri(parsed))
            {
                return false;
            }
            uri = parsed;
            return true;
        }

        public static bool IsSafeHttpsUri(Uri uri)
        {
            if (uri == null || !uri.IsAbsoluteUri)
            {
                return false;
            }
            if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            if (!string.IsNullOrEmpty(uri.UserInfo))
            {
                return false;
            }
            if (!uri.IsDefaultPort && uri.Port != 443)
            {
                return false;
            }
            string host = uri.Host;
            if (string.IsNullOrWhiteSpace(host) || host.Length > 253)
            {
                return false;
            }
            if (host.IndexOf('.') <= 0 || host.IndexOf('[') >= 0 || host.IndexOf(':') >= 0)
            {
                return false;
            }
            if (uri.HostNameType != UriHostNameType.Dns)
            {
                return false;
            }
            IPAddress parsedIp;
            if (IPAddress.TryParse(host, out parsedIp))
            {
                return false;
            }
            string lower = host.ToLowerInvariant();
            if (lower == "localhost" || lower.EndsWith(".local", StringComparison.Ordinal) || lower.EndsWith(".internal", StringComparison.Ordinal))
            {
                return false;
            }
            return true;
        }

        private static string StripSingleWww(string lowerHost)
        {
            if (lowerHost.StartsWith("www.", StringComparison.Ordinal) && lowerHost.Length > 4)
            {
                string rest = lowerHost.Substring(4);
                if (rest.IndexOf('.') > 0)
                {
                    return rest;
                }
            }
            return lowerHost;
        }

        public static bool IsSameHostOrWwwSibling(string hostA, string hostB)
        {
            if (string.IsNullOrWhiteSpace(hostA) || string.IsNullOrWhiteSpace(hostB))
            {
                return false;
            }
            string a = StripSingleWww(hostA.Trim().ToLowerInvariant());
            string b = StripSingleWww(hostB.Trim().ToLowerInvariant());
            return string.Equals(a, b, StringComparison.Ordinal);
        }

        public static bool IsSameDomainOrSubdomain(string candidateHost, string baseHost)
        {
            if (string.IsNullOrWhiteSpace(candidateHost) || string.IsNullOrWhiteSpace(baseHost))
            {
                return false;
            }
            string apex = StripSingleWww(baseHost.Trim().ToLowerInvariant());
            if (apex.IndexOf('.') <= 0)
            {
                return false;
            }
            string cand = candidateHost.Trim().ToLowerInvariant();
            return string.Equals(cand, apex, StringComparison.Ordinal) ||
                   cand.EndsWith("." + apex, StringComparison.Ordinal);
        }

        public static bool IsValidSha256Hex(string value)
        {
            if (string.IsNullOrEmpty(value) || value.Length != 64)
            {
                return false;
            }
            for (int i = 0; i < 64; i++)
            {
                char c = value[i];
                bool isHex = (c >= '0' && c <= '9') ||
                             (c >= 'a' && c <= 'f') ||
                             (c >= 'A' && c <= 'F');
                if (!isHex)
                {
                    return false;
                }
            }
            return true;
        }

        public static string SanitizeServerIp(string raw, string fallback)
        {
            if (string.IsNullOrWhiteSpace(raw))
            {
                return fallback;
            }
            var sb = new StringBuilder();
            string trimmed = raw.Trim();
            for (int i = 0; i < trimmed.Length; i++)
            {
                char c = trimmed[i];
                if (c < 32 || c == '"' || c == '\'' || c == '\\' || c == ' ')
                {
                    continue;
                }
                sb.Append(c);
            }
            string cleaned = sb.ToString();
            return cleaned.Length > 0 ? cleaned : fallback;
        }

        public static string ComputeSha1(string filePath)
        {
            using (var sha = SHA1.Create())
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 131072))
            {
                return ToLowerHex(sha.ComputeHash(fs));
            }
        }

        public static string ComputeSha256(string filePath)
        {
            using (var sha = SHA256.Create())
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 131072))
            {
                return ToLowerHex(sha.ComputeHash(fs));
            }
        }

        public static string ComputeSha512(string filePath)
        {
            using (var sha = SHA512.Create())
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 131072))
            {
                return ToLowerHex(sha.ComputeHash(fs));
            }
        }

        public static byte[] ComputeSha256Slice(Stream stream, long offset, long length)
        {
            stream.Seek(offset, SeekOrigin.Begin);
            byte[] buffer = new byte[1048576];
            long remaining = length;
            using (var sha = SHA256.Create())
            {
                while (remaining > 0)
                {
                    int toRead = remaining > buffer.Length ? buffer.Length : (int)remaining;
                    int read = stream.Read(buffer, 0, toRead);
                    if (read <= 0)
                    {
                        throw new EndOfStreamException("Payload bị cắt cụt khi kiểm tra SHA-256.");
                    }
                    sha.TransformBlock(buffer, 0, read, null, 0);
                    remaining -= read;
                }
                sha.TransformFinalBlock(new byte[0], 0, 0);
                return sha.Hash;
            }
        }

        public static bool ConstantTimeEquals(byte[] a, byte[] b)
        {
            if (a == null || b == null || a.Length != b.Length)
            {
                return false;
            }
            int diff = 0;
            for (int i = 0; i < a.Length; i++)
            {
                diff |= a[i] ^ b[i];
            }
            return diff == 0;
        }

        public static bool ConstantTimeHexEquals(string a, string b)
        {
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b) || a.Length != b.Length)
            {
                return false;
            }
            int diff = 0;
            for (int i = 0; i < a.Length; i++)
            {
                diff |= char.ToLowerInvariant(a[i]) ^ char.ToLowerInvariant(b[i]);
            }
            return diff == 0;
        }

        public static string ToLowerHex(byte[] bytes)
        {
            if (bytes == null)
            {
                return string.Empty;
            }
            var sb = new StringBuilder(bytes.Length * 2);
            const string hex = "0123456789abcdef";
            for (int i = 0; i < bytes.Length; i++)
            {
                sb.Append(hex[bytes[i] >> 4]);
                sb.Append(hex[bytes[i] & 0x0F]);
            }
            return sb.ToString();
        }

        public static void AtomicMove(string tempFile, string destFile)
        {
            string parent = Path.GetDirectoryName(destFile);
            if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
            {
                Directory.CreateDirectory(parent);
            }
            if (File.Exists(destFile))
            {
                File.Delete(destFile);
            }
            File.Move(tempFile, destFile);
        }

        public static void WriteUtf8NoBomAtomic(string destFile, string content)
        {
            string parent = Path.GetDirectoryName(destFile);
            if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
            {
                Directory.CreateDirectory(parent);
            }
            string tempFile = destFile + ".tmp-" + Guid.NewGuid().ToString("N").Substring(0, 8);
            try
            {
                var utf8NoBom = new UTF8Encoding(false);
                File.WriteAllText(tempFile, content, utf8NoBom);
                AtomicMove(tempFile, destFile);
            }
            finally
            {
                if (File.Exists(tempFile))
                {
                    try { File.Delete(tempFile); } catch { }
                }
            }
        }

        public static string FormatBytes(long bytes)
        {
            if (bytes < 1024) return bytes + " B";
            double kb = bytes / 1024.0;
            if (kb < 1024.0) return kb.ToString("0.0") + " KB";
            double mb = kb / 1024.0;
            if (mb < 1024.0) return mb.ToString("0.00") + " MB";
            return (mb / 1024.0).ToString("0.00") + " GB";
        }
    }
}
