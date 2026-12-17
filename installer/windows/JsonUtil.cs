using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Web.Script.Serialization;

namespace CobbleVN.Installer
{
    internal static class JsonUtil
    {
        public static object Parse(string json)
        {
            var serializer = new JavaScriptSerializer();
            serializer.MaxJsonLength = 32 * 1024 * 1024;
            serializer.RecursionLimit = 128;
            return serializer.DeserializeObject(json);
        }

        public static Dictionary<string, object> ParseObject(string json)
        {
            object parsed = Parse(json);
            var dict = parsed as Dictionary<string, object>;
            if (dict == null)
            {
                throw new InvalidOperationException("Dữ liệu JSON không phải object.");
            }
            return dict;
        }

        public static string GetString(IDictionary<string, object> dict, string key, string fallback)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null)
            {
                return fallback;
            }
            return Convert.ToString(dict[key], CultureInfo.InvariantCulture);
        }

        public static int GetInt(IDictionary<string, object> dict, string key, int fallback)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null)
            {
                return fallback;
            }
            try
            {
                return Convert.ToInt32(dict[key], CultureInfo.InvariantCulture);
            }
            catch
            {
                return fallback;
            }
        }

        public static long GetLong(IDictionary<string, object> dict, string key, long fallback)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null)
            {
                return fallback;
            }
            try
            {
                return Convert.ToInt64(dict[key], CultureInfo.InvariantCulture);
            }
            catch
            {
                return fallback;
            }
        }

        public static bool GetBool(IDictionary<string, object> dict, string key, bool fallback)
        {
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null)
            {
                return fallback;
            }
            try
            {
                return Convert.ToBoolean(dict[key], CultureInfo.InvariantCulture);
            }
            catch
            {
                return fallback;
            }
        }

        public static List<string> GetStringList(IDictionary<string, object> dict, string key)
        {
            var result = new List<string>();
            if (dict == null || !dict.ContainsKey(key) || dict[key] == null)
            {
                return result;
            }
            var enumerable = dict[key] as IEnumerable;
            if (enumerable == null || dict[key] is string)
            {
                return result;
            }
            foreach (object item in enumerable)
            {
                if (item != null)
                {
                    result.Add(Convert.ToString(item, CultureInfo.InvariantCulture));
                }
            }
            return result;
        }

        public static string SerializePretty(object value)
        {
            var sb = new StringBuilder();
            WriteValue(sb, value, 0);
            sb.Append('\n');
            return sb.ToString();
        }

        public static string SerializeCompact(object value)
        {
            var sb = new StringBuilder();
            WriteCompact(sb, value);
            return sb.ToString();
        }

        private static void WriteIndent(StringBuilder sb, int level)
        {
            for (int i = 0; i < level * 2; i++)
            {
                sb.Append(' ');
            }
        }

        private static void WriteString(StringBuilder sb, string s)
        {
            sb.Append('"');
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 32)
                        {
                            sb.Append("\\u");
                            sb.Append(((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        }
                        else
                        {
                            sb.Append(c);
                        }
                        break;
                }
            }
            sb.Append('"');
        }

        private static void WritePrimitive(StringBuilder sb, object value)
        {
            if (value == null)
            {
                sb.Append("null");
            }
            else if (value is bool)
            {
                sb.Append(((bool)value) ? "true" : "false");
            }
            else if (value is string)
            {
                WriteString(sb, (string)value);
            }
            else if (value is int || value is long || value is short || value is byte ||
                     value is uint || value is ulong || value is ushort || value is sbyte)
            {
                sb.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
            }
            else if (value is double || value is float || value is decimal)
            {
                sb.Append(Convert.ToString(value, CultureInfo.InvariantCulture));
            }
            else if (value is DateTime)
            {
                WriteString(sb, ((DateTime)value).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture));
            }
            else
            {
                WriteString(sb, Convert.ToString(value, CultureInfo.InvariantCulture));
            }
        }

        private static void WriteValue(StringBuilder sb, object value, int indent)
        {
            var dict = value as IDictionary<string, object>;
            if (dict != null)
            {
                if (dict.Count == 0)
                {
                    sb.Append("{}");
                    return;
                }
                sb.Append("{\n");
                int idx = 0;
                foreach (var kv in dict)
                {
                    WriteIndent(sb, indent + 1);
                    WriteString(sb, kv.Key);
                    sb.Append(": ");
                    WriteValue(sb, kv.Value, indent + 1);
                    idx++;
                    if (idx < dict.Count) sb.Append(',');
                    sb.Append('\n');
                }
                WriteIndent(sb, indent);
                sb.Append('}');
                return;
            }

            var rawDict = value as IDictionary;
            if (rawDict != null)
            {
                if (rawDict.Count == 0)
                {
                    sb.Append("{}");
                    return;
                }
                sb.Append("{\n");
                int idx = 0;
                foreach (DictionaryEntry de in rawDict)
                {
                    WriteIndent(sb, indent + 1);
                    WriteString(sb, Convert.ToString(de.Key, CultureInfo.InvariantCulture));
                    sb.Append(": ");
                    WriteValue(sb, de.Value, indent + 1);
                    idx++;
                    if (idx < rawDict.Count) sb.Append(',');
                    sb.Append('\n');
                }
                WriteIndent(sb, indent);
                sb.Append('}');
                return;
            }

            if (value != null && !(value is string) && value is IEnumerable)
            {
                var items = new List<object>();
                foreach (object item in (IEnumerable)value)
                {
                    items.Add(item);
                }
                if (items.Count == 0)
                {
                    sb.Append("[]");
                    return;
                }
                sb.Append("[\n");
                for (int i = 0; i < items.Count; i++)
                {
                    WriteIndent(sb, indent + 1);
                    WriteValue(sb, items[i], indent + 1);
                    if (i < items.Count - 1) sb.Append(',');
                    sb.Append('\n');
                }
                WriteIndent(sb, indent);
                sb.Append(']');
                return;
            }

            WritePrimitive(sb, value);
        }

        private static void WriteCompact(StringBuilder sb, object value)
        {
            var dict = value as IDictionary<string, object>;
            if (dict != null)
            {
                sb.Append('{');
                int idx = 0;
                foreach (var kv in dict)
                {
                    WriteString(sb, kv.Key);
                    sb.Append(':');
                    WriteCompact(sb, kv.Value);
                    idx++;
                    if (idx < dict.Count) sb.Append(',');
                }
                sb.Append('}');
                return;
            }
            if (value != null && !(value is string) && value is IEnumerable)
            {
                sb.Append('[');
                bool first = true;
                foreach (object item in (IEnumerable)value)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    WriteCompact(sb, item);
                }
                sb.Append(']');
                return;
            }
            WritePrimitive(sb, value);
        }
    }
}
