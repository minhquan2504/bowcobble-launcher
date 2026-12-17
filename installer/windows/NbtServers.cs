using System;
using System.Collections.Generic;
using System.IO;
using System.Text;

namespace CobbleVN.Installer
{
    /// <summary>
    /// Pure C# uncompressed big-endian NBT reader/writer for Minecraft servers.dat.
    /// Supports all 13 standard NBT tag types (0..12) so existing user servers and
    /// extra fields (e.g. base64 icon, hidden, preventsChatReports) are preserved losslessly.
    /// </summary>
    internal static class NbtServers
    {
        private const byte TagEnd = 0;
        private const byte TagByte = 1;
        private const byte TagShort = 2;
        private const byte TagInt = 3;
        private const byte TagLong = 4;
        private const byte TagFloat = 5;
        private const byte TagDouble = 6;
        private const byte TagByteArray = 7;
        private const byte TagString = 8;
        private const byte TagList = 9;
        private const byte TagCompound = 10;
        private const byte TagIntArray = 11;
        private const byte TagLongArray = 12;

        private const int MaxNestingDepth = 64;
        private static readonly UTF8Encoding Utf8Strict = new UTF8Encoding(false);

        internal sealed class NbtTag
        {
            public byte Type;
            public string Name;
            public object Value;

            public NbtTag(byte type, string name, object value)
            {
                Type = type;
                Name = name;
                Value = value;
            }
        }

        internal sealed class NbtListValue
        {
            public byte ElementType;
            public List<object> Items = new List<object>();
        }

        internal sealed class NbtCompoundValue
        {
            public List<NbtTag> Children = new List<NbtTag>();

            public NbtTag Find(string name)
            {
                for (int i = 0; i < Children.Count; i++)
                {
                    if (string.Equals(Children[i].Name, name, StringComparison.Ordinal))
                    {
                        return Children[i];
                    }
                }
                return null;
            }

            public string GetString(string name)
            {
                NbtTag tag = Find(name);
                if (tag != null && tag.Type == TagString && tag.Value is string)
                {
                    return (string)tag.Value;
                }
                return null;
            }

            public void SetString(string name, string val)
            {
                NbtTag existing = Find(name);
                if (existing != null)
                {
                    existing.Type = TagString;
                    existing.Value = val ?? string.Empty;
                }
                else
                {
                    Children.Add(new NbtTag(TagString, name, val ?? string.Empty));
                }
            }

            public void SetByte(string name, byte val)
            {
                NbtTag existing = Find(name);
                if (existing != null)
                {
                    existing.Type = TagByte;
                    existing.Value = val;
                }
                else
                {
                    Children.Add(new NbtTag(TagByte, name, val));
                }
            }
        }

        public static void UpsertServer(string serversDatPath, string serverName, string serverIp, byte acceptTextures, Action<string> log)
        {
            NbtCompoundValue root = null;

            if (File.Exists(serversDatPath))
            {
                string backupPath = serversDatPath + ".bak";
                try
                {
                    File.Copy(serversDatPath, backupPath, true);
                }
                catch (Exception ex)
                {
                    if (log != null) log("Cảnh báo: không tạo được servers.dat.bak: " + ex.Message);
                }

                try
                {
                    using (var fs = new FileStream(serversDatPath, FileMode.Open, FileAccess.Read, FileShare.Read))
                    {
                        root = ReadRootCompound(fs);
                    }
                }
                catch (Exception ex)
                {
                    string corruptBackup = serversDatPath + ".corrupt-" + DateTime.Now.ToString("yyyyMMdd-HHmmss");
                    try { File.Copy(serversDatPath, corruptBackup, true); } catch { }
                    if (log != null)
                    {
                        log("Cảnh báo: servers.dat cũ bị lỗi định dạng (" + ex.Message + "), đã sao lưu sang " + Path.GetFileName(corruptBackup) + " và tạo mới.");
                    }
                    root = null;
                }
            }

            if (root == null)
            {
                root = new NbtCompoundValue();
            }

            NbtTag serversTag = root.Find("servers");
            NbtListValue list;
            if (serversTag != null && serversTag.Type == TagList && serversTag.Value is NbtListValue)
            {
                list = (NbtListValue)serversTag.Value;
                if (list.Items.Count == 0)
                {
                    list.ElementType = TagCompound;
                }
            }
            else
            {
                list = new NbtListValue();
                list.ElementType = TagCompound;
                if (serversTag != null)
                {
                    serversTag.Type = TagList;
                    serversTag.Value = list;
                }
                else
                {
                    root.Children.Add(new NbtTag(TagList, "servers", list));
                }
            }

            if (list.ElementType != TagCompound)
            {
                // Preserve non-compound malformed list by replacing safely
                list = new NbtListValue();
                list.ElementType = TagCompound;
                root.Find("servers").Value = list;
            }

            NbtCompoundValue matched = null;
            for (int i = 0; i < list.Items.Count; i++)
            {
                var entry = list.Items[i] as NbtCompoundValue;
                if (entry == null) continue;
                string existingIp = entry.GetString("ip") ?? string.Empty;
                string existingName = entry.GetString("name") ?? string.Empty;
                if (string.Equals(existingIp.Trim(), serverIp.Trim(), StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(existingName.Trim(), serverName.Trim(), StringComparison.OrdinalIgnoreCase) ||
                    existingName.IndexOf("CobbleVN", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    existingName.IndexOf("BowCobble", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    existingIp.IndexOf("cobblevn.vn", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    existingIp.IndexOf("bowcobble.io.vn", StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    matched = entry;
                    break;
                }
            }

            if (matched != null)
            {
                matched.SetString("name", serverName);
                matched.SetString("ip", serverIp);
                matched.SetByte("acceptTextures", acceptTextures);
            }
            else
            {
                var created = new NbtCompoundValue();
                created.SetByte("acceptTextures", acceptTextures);
                created.SetString("ip", serverIp);
                created.SetString("name", serverName);
                list.Items.Add(created);
            }

            string parent = Path.GetDirectoryName(serversDatPath);
            if (!string.IsNullOrEmpty(parent) && !Directory.Exists(parent))
            {
                Directory.CreateDirectory(parent);
            }

            string tempPath = serversDatPath + ".tmp-" + Guid.NewGuid().ToString("N").Substring(0, 8);
            try
            {
                using (var fs = new FileStream(tempPath, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    WriteRootCompound(fs, root);
                }
                SafePaths.AtomicMove(tempPath, serversDatPath);
            }
            finally
            {
                if (File.Exists(tempPath))
                {
                    try { File.Delete(tempPath); } catch { }
                }
            }
        }

        private static NbtCompoundValue ReadRootCompound(Stream s)
        {
            int tagType = s.ReadByte();
            if (tagType != TagCompound)
            {
                throw new InvalidDataException("Root NBT tag không phải TAG_Compound (nhận " + tagType + ").");
            }
            ReadString(s); // root name, normally ""
            return ReadCompoundPayload(s, 0);
        }

        private static void WriteRootCompound(Stream s, NbtCompoundValue root)
        {
            s.WriteByte(TagCompound);
            WriteString(s, string.Empty);
            WriteCompoundPayload(s, root);
        }

        private static NbtCompoundValue ReadCompoundPayload(Stream s, int depth)
        {
            if (depth > MaxNestingDepth)
            {
                throw new InvalidDataException("NBT lồng nhau quá sâu.");
            }
            var compound = new NbtCompoundValue();
            while (true)
            {
                int typeByte = s.ReadByte();
                if (typeByte < 0)
                {
                    throw new EndOfStreamException("Kết thúc file bất ngờ trong TAG_Compound.");
                }
                if (typeByte == TagEnd)
                {
                    break;
                }
                string name = ReadString(s);
                object payload = ReadPayload(s, (byte)typeByte, depth + 1);
                compound.Children.Add(new NbtTag((byte)typeByte, name, payload));
            }
            return compound;
        }

        private static object ReadPayload(Stream s, byte tagType, int depth)
        {
            switch (tagType)
            {
                case TagByte:
                    return ReadExactByte(s);
                case TagShort:
                    return ReadExact(s, 2);
                case TagInt:
                    return ReadExact(s, 4);
                case TagLong:
                    return ReadExact(s, 8);
                case TagFloat:
                    return ReadExact(s, 4);
                case TagDouble:
                    return ReadExact(s, 8);
                case TagByteArray:
                {
                    int len = ReadInt32BE(s);
                    if (len < 0 || len > 32 * 1024 * 1024) throw new InvalidDataException("TAG_Byte_Array độ dài không hợp lệ: " + len);
                    return ReadExact(s, len);
                }
                case TagString:
                    return ReadString(s);
                case TagList:
                {
                    if (depth > MaxNestingDepth) throw new InvalidDataException("NBT list lồng nhau quá sâu.");
                    var list = new NbtListValue();
                    list.ElementType = ReadExactByte(s);
                    int count = ReadInt32BE(s);
                    if (count < 0 || count > 1000000) throw new InvalidDataException("TAG_List số phần tử không hợp lệ: " + count);
                    for (int i = 0; i < count; i++)
                    {
                        list.Items.Add(ReadPayload(s, list.ElementType, depth + 1));
                    }
                    return list;
                }
                case TagCompound:
                    return ReadCompoundPayload(s, depth);
                case TagIntArray:
                {
                    int count = ReadInt32BE(s);
                    if (count < 0 || count > 8 * 1024 * 1024) throw new InvalidDataException("TAG_Int_Array độ dài không hợp lệ: " + count);
                    return ReadExact(s, count * 4);
                }
                case TagLongArray:
                {
                    int count = ReadInt32BE(s);
                    if (count < 0 || count > 4 * 1024 * 1024) throw new InvalidDataException("TAG_Long_Array độ dài không hợp lệ: " + count);
                    return ReadExact(s, count * 8);
                }
                default:
                    throw new InvalidDataException("Mã NBT tag không hỗ trợ: " + tagType);
            }
        }

        private static void WriteCompoundPayload(Stream s, NbtCompoundValue compound)
        {
            for (int i = 0; i < compound.Children.Count; i++)
            {
                NbtTag child = compound.Children[i];
                s.WriteByte(child.Type);
                WriteString(s, child.Name ?? string.Empty);
                WritePayload(s, child.Type, child.Value);
            }
            s.WriteByte(TagEnd);
        }

        private static void WritePayload(Stream s, byte tagType, object value)
        {
            switch (tagType)
            {
                case TagByte:
                    s.WriteByte(Convert.ToByte(value));
                    break;
                case TagShort:
                case TagInt:
                case TagLong:
                case TagFloat:
                case TagDouble:
                {
                    byte[] raw = (byte[])value;
                    s.Write(raw, 0, raw.Length);
                    break;
                }
                case TagByteArray:
                {
                    byte[] raw = (byte[])value;
                    WriteInt32BE(s, raw.Length);
                    s.Write(raw, 0, raw.Length);
                    break;
                }
                case TagString:
                    WriteString(s, (string)value ?? string.Empty);
                    break;
                case TagList:
                {
                    var list = (NbtListValue)value;
                    s.WriteByte(list.ElementType);
                    WriteInt32BE(s, list.Items.Count);
                    for (int i = 0; i < list.Items.Count; i++)
                    {
                        WritePayload(s, list.ElementType, list.Items[i]);
                    }
                    break;
                }
                case TagCompound:
                    WriteCompoundPayload(s, (NbtCompoundValue)value);
                    break;
                case TagIntArray:
                {
                    byte[] raw = (byte[])value;
                    WriteInt32BE(s, raw.Length / 4);
                    s.Write(raw, 0, raw.Length);
                    break;
                }
                case TagLongArray:
                {
                    byte[] raw = (byte[])value;
                    WriteInt32BE(s, raw.Length / 8);
                    s.Write(raw, 0, raw.Length);
                    break;
                }
                default:
                    throw new InvalidDataException("Không thể ghi NBT tag: " + tagType);
            }
        }

        private static byte ReadExactByte(Stream s)
        {
            int b = s.ReadByte();
            if (b < 0) throw new EndOfStreamException("Thiếu dữ liệu NBT.");
            return (byte)b;
        }

        private static byte[] ReadExact(Stream s, int count)
        {
            byte[] buf = new byte[count];
            int got = 0;
            while (got < count)
            {
                int r = s.Read(buf, got, count - got);
                if (r <= 0) throw new EndOfStreamException("Thiếu dữ liệu NBT (" + got + "/" + count + ").");
                got += r;
            }
            return buf;
        }

        private static ushort ReadUInt16BE(Stream s)
        {
            byte[] b = ReadExact(s, 2);
            return (ushort)((b[0] << 8) | b[1]);
        }

        private static int ReadInt32BE(Stream s)
        {
            byte[] b = ReadExact(s, 4);
            return (b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3];
        }

        private static void WriteUInt16BE(Stream s, ushort val)
        {
            s.WriteByte((byte)((val >> 8) & 0xFF));
            s.WriteByte((byte)(val & 0xFF));
        }

        private static void WriteInt32BE(Stream s, int val)
        {
            s.WriteByte((byte)((val >> 24) & 0xFF));
            s.WriteByte((byte)((val >> 16) & 0xFF));
            s.WriteByte((byte)((val >> 8) & 0xFF));
            s.WriteByte((byte)(val & 0xFF));
        }

        private static string ReadString(Stream s)
        {
            ushort len = ReadUInt16BE(s);
            if (len == 0) return string.Empty;
            byte[] bytes = ReadExact(s, len);
            return Utf8Strict.GetString(bytes);
        }

        private static void WriteString(Stream s, string text)
        {
            byte[] bytes = Utf8Strict.GetBytes(text ?? string.Empty);
            if (bytes.Length > ushort.MaxValue)
            {
                throw new InvalidDataException("Chuỗi NBT vượt quá 65535 byte.");
            }
            WriteUInt16BE(s, (ushort)bytes.Length);
            if (bytes.Length > 0)
            {
                s.Write(bytes, 0, bytes.Length);
            }
        }
    }
}
