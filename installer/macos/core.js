/* eslint-disable */
// CobbleVN Universal macOS Installer Core (pure ES2019 — runs in BOTH macOS JXA & Node.js)
(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
  root.CobbleVNMacCore = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var PROFILE_KEY = "cobblevn_vinhha";
  var VERSION_ID = "CobbleVN-1.21.1";
  var MANAGED_FILE = ".cobblevn-managed.json";
  var COBBLEVN_RP_FILE = "CobbleVN-resourcepack.zip";
  var DEFAULT_SHADER_FILE = "ComplementaryUnbound_r5.10.zip";
  var ALLOWED_DOWNLOAD_HOSTS = [
    "cdn.modrinth.com",
    "github.com",
    "objects.githubusercontent.com",
  ];
  var KNOWN_HD_PACKS = [
    "file/Classic Grass.zip",
    "file/Better Leaves.zip",
    "file/Fresh Moves.zip",
    "file/PokeRods3D.zip",
    "file/Emissive Cobblemon Ores.zip",
    "file/Canon PC Wallpapers.zip",
  ];

  function detectMacArch(unameM, procTranslated) {
    var raw = String(unameM || "").trim().toLowerCase();
    var translated = String(procTranslated || "").trim() === "1";
    if (raw === "arm64" || raw === "aarch64") {
      return {
        arch: "arm64",
        underRosetta: false,
        label: "Apple Silicon (M-series · arm64)",
        javaArchHint: "Java 21 ARM64 (native Apple Silicon)",
        defaultPreset: "smooth",
      };
    }
    if (raw === "x86_64" && translated) {
      return {
        arch: "arm64",
        underRosetta: true,
        label: "Apple Silicon (đang chạy qua Rosetta 2)",
        javaArchHint: "Nên dùng Java 21 ARM64 native để đạt FPS cao nhất",
        defaultPreset: "smooth",
      };
    }
    if (raw === "x86_64" || raw === "amd64") {
      return {
        arch: "x86_64",
        underRosetta: false,
        label: "Mac Intel (x86_64)",
        javaArchHint: "Java 21 x86_64 (Intel)",
        defaultPreset: "smooth",
      };
    }
    return {
      arch: "unknown",
      underRosetta: false,
      label: "macOS (" + (raw || "không rõ") + ")",
      javaArchHint: "Java 21",
      defaultPreset: "smooth",
    };
  }

  function recommendRamGb(totalMemBytes) {
    var bytes = Number(totalMemBytes);
    if (!isFinite(bytes) || bytes <= 0) return 4;
    var gb = bytes / (1024 * 1024 * 1024);
    if (gb <= 6.5) return 3;
    return 4;
  }

  function clampRamGb(ramGb) {
    var n = Math.round(Number(ramGb));
    if (!isFinite(n)) return 4;
    if (n < 2) return 2;
    if (n > 8) return 8;
    return n;
  }

  function buildJavaArgs(ramGb) {
    var r = clampRamGb(ramGb);
    var xms = r < 2 ? r : 2;
    return (
      "-Xmx" +
      r +
      "G -Xms" +
      xms +
      "G -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=200"
    );
  }

  function isAllowedHttpsUrl(rawUrl) {
    if (typeof rawUrl !== "string") return false;
    var s = rawUrl.trim();
    if (!s || s.length > 2048) return false;
    if (/[\s\r\n\t\0]/.test(s)) return false;
    var m = /^https:\/\/([^\/?#]+)(?:[\/?#]|$)/i.exec(s);
    if (!m) return false;
    var authority = m[1];
    if (authority.indexOf("@") !== -1) return false;
    var host = authority;
    var colon = authority.indexOf(":");
    if (colon !== -1) {
      host = authority.slice(0, colon);
      var port = authority.slice(colon + 1);
      if (port !== "443") return false;
    }
    host = host.toLowerCase();
    for (var i = 0; i < ALLOWED_DOWNLOAD_HOSTS.length; i++) {
      if (ALLOWED_DOWNLOAD_HOSTS[i] === host) return true;
    }
    return false;
  }

  function resolveRedirectUrl(currentUrl, locationHeader) {
    if (typeof locationHeader !== "string") return null;
    var loc = locationHeader.trim();
    if (!loc || /[\r\n\0]/.test(loc)) return null;
    if (/^https?:\/\//i.test(loc)) return loc;
    var originMatch = /^(https:\/\/[^\/?#]+)/i.exec(String(currentUrl || "").trim());
    if (!originMatch) return null;
    if (loc.indexOf("//") === 0) return "https:" + loc;
    if (loc.charAt(0) === "/") return originMatch[1] + loc;
    var baseNoQuery = String(currentUrl).split(/[?#]/)[0];
    var slash = baseNoQuery.lastIndexOf("/");
    var dir = slash >= originMatch[1].length ? baseNoQuery.slice(0, slash + 1) : originMatch[1] + "/";
    return dir + loc;
  }

  function normalizeSafeRelPath(raw) {
    if (typeof raw !== "string") return null;
    if (/[\0\r\n]/.test(raw)) return null;
    var s = raw.replace(/\\/g, "/").trim();
    if (!s || s.charAt(0) === "/") return null;
    if (/^[a-zA-Z]:/.test(s)) return null;
    var parts = s.split("/");
    var clean = [];
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i];
      if (!seg) continue;
      if (seg === "." || seg === "..") return null;
      if (/[\x00-\x1f\x7f]/.test(seg)) return null;
      clean.push(seg);
    }
    if (clean.length === 0) return null;
    return clean.join("/");
  }

  function normalizePreset(raw) {
    var s = String(raw || "smooth").trim().toLowerCase();
    if (s === "full" || s === "lite" || s === "smooth") return s;
    if (s === "balanced" || s === "medium") return "smooth";
    return "smooth";
  }

  function selectMrpackEntries(indexObj, rawPreset) {
    var preset = normalizePreset(rawPreset);
    var rawFiles = indexObj && Array.isArray(indexObj.files) ? indexObj.files : [];
    var selected = [];
    var hdPacks = [];
    var shaderPack = "";
    var skippedOptional = 0;

    for (var i = 0; i < rawFiles.length; i++) {
      var f = rawFiles[i];
      if (!f || typeof f !== "object") continue;
      var norm = normalizeSafeRelPath(String(f.path || ""));
      if (!norm) {
        throw new Error("Đường dẫn không an toàn trong modrinth.index.json: " + String(f.path || ""));
      }
      // Bỏ qua mod đánh dấu client=unsupported (phòng thủ thêm)
      if (f.env && typeof f.env.client === "string" && f.env.client.toLowerCase() === "unsupported") {
        continue;
      }

      var lower = norm.toLowerCase();
      var baseName = norm.slice(norm.lastIndexOf("/") + 1);
      var isRp = lower.indexOf("resourcepacks/") === 0;
      var isShader = lower.indexOf("shaderpacks/") === 0;

      if (isRp) hdPacks.push(baseName);
      if (isShader && !shaderPack) shaderPack = baseName;

      if (isRp && preset === "lite") {
        skippedOptional++;
        continue;
      }
      if (isShader && preset !== "full") {
        skippedOptional++;
        continue;
      }

      var rawUrls = Array.isArray(f.downloads) ? f.downloads : [];
      var urls = [];
      for (var u = 0; u < rawUrls.length; u++) {
        if (isAllowedHttpsUrl(rawUrls[u])) urls.push(String(rawUrls[u]).trim());
      }
      var hashes = f.hashes && typeof f.hashes === "object" ? f.hashes : {};
      selected.push({
        path: norm,
        sha1: String(hashes.sha1 || "").trim().toLowerCase(),
        sha512: String(hashes.sha512 || "").trim().toLowerCase(),
        fileSize: Number(f.fileSize || 0),
        downloads: urls,
        required: lower.indexOf("mods/") === 0,
      });
    }

    return {
      preset: preset,
      entries: selected,
      hdPacks: preset === "lite" ? [] : hdPacks,
      allHdPacks: hdPacks,
      shaderPack: shaderPack || DEFAULT_SHADER_FILE,
      enableShaders: preset === "full",
      skippedOptional: skippedOptional,
    };
  }

  function hasCaseInsensitive(arr, val) {
    var target = String(val).toLowerCase();
    for (var i = 0; i < arr.length; i++) {
      if (String(arr[i]).toLowerCase() === target) return true;
    }
    return false;
  }

  function setLineWithSep(lines, key, sep, val) {
    var prefix = key + sep;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf(prefix) === 0) {
        lines[i] = prefix + val;
        return;
      }
    }
    lines.push(prefix + val);
  }

  function patchOptionsTxtContent(existingText, hdPackFilenames, rawPreset) {
    var preset = normalizePreset(rawPreset);
    var lines = existingText ? String(existingText).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n") : [];
    while (lines.length > 0 && lines[lines.length - 1] === "") {
      lines.pop();
    }

    var existingPacks = [];
    var rpLineIdx = -1;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].indexOf("resourcePacks:") === 0) {
        rpLineIdx = i;
        var rawArr = lines[i].slice("resourcePacks:".length).trim();
        try {
          var parsed = JSON.parse(rawArr);
          if (Array.isArray(parsed)) {
            for (var j = 0; j < parsed.length; j++) {
              if (parsed[j] !== null && parsed[j] !== undefined) {
                existingPacks.push(String(parsed[j]));
              }
            }
          }
        } catch (e) {
          // ignore corrupt array
        }
        break;
      }
    }

    var cvnToken = "file/" + COBBLEVN_RP_FILE;
    var merged = [];
    function addUnique(tok) {
      if (!hasCaseInsensitive(merged, tok)) merged.push(tok);
    }

    addUnique("vanilla");
    addUnique("fabric");

    for (var k = 0; k < existingPacks.length; k++) {
      var tok = existingPacks[k];
      if (tok.toLowerCase() === cvnToken.toLowerCase()) continue;
      if (preset === "lite" && hasCaseInsensitive(KNOWN_HD_PACKS, tok)) continue;
      addUnique(tok);
    }

    if (Array.isArray(hdPackFilenames) && preset !== "lite") {
      for (var h = 0; h < hdPackFilenames.length; h++) {
        var name = String(hdPackFilenames[h] || "").trim();
        if (!name) continue;
        var hdTok = name.toLowerCase().indexOf("file/") === 0 ? name : "file/" + name;
        if (hdTok.toLowerCase() === cvnToken.toLowerCase()) continue;
        addUnique(hdTok);
      }
    }

    // Ưu tiên cao nhất trong Minecraft = phần tử CUỐI CÙNG
    merged.push(cvnToken);
    var rpLine = "resourcePacks:" + JSON.stringify(merged);
    if (rpLineIdx >= 0) {
      lines[rpLineIdx] = rpLine;
    } else {
      lines.push(rpLine);
    }

    if (preset === "lite") {
      setLineWithSep(lines, "renderDistance", ":", "6");
      setLineWithSep(lines, "simulationDistance", ":", "5");
      setLineWithSep(lines, "particles", ":", "2");
    }

    return lines.join("\n") + "\n";
  }

  function patchIrisPropertiesContent(existingText, enableShaders, shaderPackFile) {
    var lines;
    if (existingText && String(existingText).trim().length > 0) {
      lines = String(existingText).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
      while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    } else {
      lines = ["# Managed by CobbleVN Setup (macOS Universal)"];
    }
    setLineWithSep(lines, "enableShaders", "=", enableShaders ? "true" : "false");
    setLineWithSep(lines, "shaderPack", "=", String(shaderPackFile || DEFAULT_SHADER_FILE));
    return lines.join("\n") + "\n";
  }

  function upsertLauncherProfileJson(existingText, opts) {
    var nowIso = (opts && opts.nowIso) || new Date().toISOString();
    var root = null;
    if (existingText && String(existingText).trim().length > 0) {
      try {
        var parsed = JSON.parse(String(existingText).replace(/^\uFEFF/, ""));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          root = parsed;
        }
      } catch (e) {
        root = null;
      }
    }
    if (!root) {
      root = { profiles: {}, settings: {}, version: 3 };
    }
    if (!root.profiles || typeof root.profiles !== "object" || Array.isArray(root.profiles)) {
      root.profiles = {};
    }
    var prev = root.profiles[PROFILE_KEY];
    var createdIso =
      prev && typeof prev === "object" && typeof prev.created === "string" && prev.created
        ? prev.created
        : nowIso;

    root.profiles[PROFILE_KEY] = {
      created: createdIso,
      gameDir: String(opts.gameDir),
      javaArgs: opts.javaArgs ? String(opts.javaArgs) : buildJavaArgs(opts.ramGb),
      lastUsed: nowIso,
      lastVersionId: String(opts.versionId || VERSION_ID),
      name: String(opts.displayName || "BowCobble VN"),
      type: "custom",
    };

    return JSON.stringify(root, null, 2) + "\n";
  }

  function removeLauncherProfileJson(existingText, wasCreatedByUs) {
    if (!existingText || !String(existingText).trim()) {
      return { changed: false, deleteFile: false, content: existingText || "" };
    }
    var root;
    try {
      root = JSON.parse(String(existingText).replace(/^\uFEFF/, ""));
    } catch (e) {
      return { changed: false, deleteFile: false, parseError: true, content: existingText };
    }
    if (!root || typeof root !== "object" || !root.profiles || !root.profiles[PROFILE_KEY]) {
      return { changed: false, deleteFile: false, content: existingText };
    }
    delete root.profiles[PROFILE_KEY];
    var remaining = Object.keys(root.profiles).length;
    if (wasCreatedByUs && remaining === 0) {
      return { changed: true, deleteFile: true, content: "" };
    }
    return { changed: true, deleteFile: false, content: JSON.stringify(root, null, 2) + "\n" };
  }

  function computeObsoleteManagedPaths(prevManagedDoc, nextManagedMap) {
    var out = [];
    if (!prevManagedDoc || typeof prevManagedDoc !== "object") return out;
    var prevFiles = prevManagedDoc.files && typeof prevManagedDoc.files === "object" ? prevManagedDoc.files : {};
    var nextFiles = nextManagedMap && typeof nextManagedMap === "object" ? nextManagedMap : {};
    var keys = Object.keys(prevFiles);
    for (var i = 0; i < keys.length; i++) {
      var rel = keys[i];
      if (Object.prototype.hasOwnProperty.call(nextFiles, rel)) continue;
      var norm = normalizeSafeRelPath(rel);
      if (!norm) continue;
      var rec = prevFiles[rel];
      var sha1 = typeof rec === "string" ? rec : rec && typeof rec.sha1 === "string" ? rec.sha1 : "";
      if (sha1) {
        out.push({ path: norm, sha1: sha1.toLowerCase() });
      }
    }
    return out;
  }

  // =========================================================================
  // Pure JS UTF-8 & Minecraft Uncompressed Binary NBT (servers.dat)
  // =========================================================================
  function utf8Encode(str) {
    var s = String(str || "");
    var out = [];
    for (var i = 0; i < s.length; i++) {
      var cp = s.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
        var lo = s.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = ((cp - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
          i++;
        }
      }
      if (cp < 0x80) {
        out.push(cp);
      } else if (cp < 0x800) {
        out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      } else if (cp < 0x10000) {
        out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      } else {
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f)
        );
      }
    }
    return out;
  }

  function utf8Decode(bytes, start, len) {
    var out = "";
    var i = start;
    var end = start + len;
    while (i < end) {
      var b0 = bytes[i++] & 0xff;
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if ((b0 & 0xe0) === 0xc0 && i < end) {
        var b1 = bytes[i++] & 0xff;
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
      } else if ((b0 & 0xf0) === 0xe0 && i + 1 < end) {
        var c1 = bytes[i++] & 0xff;
        var c2 = bytes[i++] & 0xff;
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((c1 & 0x3f) << 6) | (c2 & 0x3f));
      } else if ((b0 & 0xf8) === 0xf0 && i + 2 < end) {
        var d1 = bytes[i++] & 0xff;
        var d2 = bytes[i++] & 0xff;
        var d3 = bytes[i++] & 0xff;
        var cp = ((b0 & 0x07) << 18) | ((d1 & 0x3f) << 12) | ((d2 & 0x3f) << 6) | (d3 & 0x3f);
        cp -= 0x10000;
        out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
      } else {
        out += "\ufffd";
      }
    }
    return out;
  }

  function readU16BE(b, o) {
    return ((b[o] & 0xff) << 8) | (b[o + 1] & 0xff);
  }
  function readI32BE(b, o) {
    return (
      ((b[o] & 0xff) << 24) |
      ((b[o + 1] & 0xff) << 16) |
      ((b[o + 2] & 0xff) << 8) |
      (b[o + 3] & 0xff)
    );
  }
  function pushU16BE(out, v) {
    out.push((v >>> 8) & 0xff, v & 0xff);
  }
  function pushI32BE(out, v) {
    out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  }
  function pushNbtString(out, str) {
    var enc = utf8Encode(str);
    if (enc.length > 65535) throw new Error("Chuỗi NBT quá dài (>65535 bytes)");
    pushU16BE(out, enc.length);
    for (var i = 0; i < enc.length; i++) out.push(enc[i]);
  }

  function sliceRaw(bytes, start, end) {
    var a = [];
    for (var i = start; i < end; i++) a.push(bytes[i] & 0xff);
    return a;
  }

  function parseNbtPayload(bytes, st, tagType, depth) {
    if (depth > 32) throw new Error("NBT lồng quá sâu");
    var start = st.pos;
    if (tagType === 1) {
      if (st.pos + 1 > bytes.length) throw new Error("NBT EOF");
      var bv = bytes[st.pos++] & 0xff;
      return { type: 1, value: bv > 127 ? bv - 256 : bv };
    }
    if (tagType === 2) {
      if (st.pos + 2 > bytes.length) throw new Error("NBT EOF");
      st.pos += 2;
      return { type: 2, raw: sliceRaw(bytes, start, st.pos) };
    }
    if (tagType === 3 || tagType === 5) {
      if (st.pos + 4 > bytes.length) throw new Error("NBT EOF");
      st.pos += 4;
      return { type: tagType, raw: sliceRaw(bytes, start, st.pos) };
    }
    if (tagType === 4 || tagType === 6) {
      if (st.pos + 8 > bytes.length) throw new Error("NBT EOF");
      st.pos += 8;
      return { type: tagType, raw: sliceRaw(bytes, start, st.pos) };
    }
    if (tagType === 7) {
      if (st.pos + 4 > bytes.length) throw new Error("NBT EOF");
      var blen = readI32BE(bytes, st.pos);
      st.pos += 4;
      if (blen < 0 || st.pos + blen > bytes.length) throw new Error("NBT bad byte array");
      st.pos += blen;
      return { type: 7, raw: sliceRaw(bytes, start, st.pos) };
    }
    if (tagType === 8) {
      if (st.pos + 2 > bytes.length) throw new Error("NBT EOF");
      var slen = readU16BE(bytes, st.pos);
      st.pos += 2;
      if (st.pos + slen > bytes.length) throw new Error("NBT bad string");
      var sv = utf8Decode(bytes, st.pos, slen);
      st.pos += slen;
      return { type: 8, value: sv };
    }
    if (tagType === 9) {
      if (st.pos + 5 > bytes.length) throw new Error("NBT EOF");
      var elemType = bytes[st.pos++] & 0xff;
      var count = readI32BE(bytes, st.pos);
      st.pos += 4;
      if (count < 0 || count > 100000) throw new Error("NBT bad list count");
      var items = [];
      for (var i = 0; i < count; i++) {
        items.push(parseNbtPayload(bytes, st, elemType, depth + 1));
      }
      return { type: 9, elemType: elemType, items: items };
    }
    if (tagType === 10) {
      var entries = [];
      while (true) {
        if (st.pos >= bytes.length) throw new Error("NBT compound EOF");
        var childType = bytes[st.pos++] & 0xff;
        if (childType === 0) break;
        if (st.pos + 2 > bytes.length) throw new Error("NBT name EOF");
        var nlen = readU16BE(bytes, st.pos);
        st.pos += 2;
        if (st.pos + nlen > bytes.length) throw new Error("NBT bad name");
        var name = utf8Decode(bytes, st.pos, nlen);
        st.pos += nlen;
        var val = parseNbtPayload(bytes, st, childType, depth + 1);
        entries.push({ name: name, tag: val });
      }
      return { type: 10, entries: entries };
    }
    if (tagType === 11) {
      if (st.pos + 4 > bytes.length) throw new Error("NBT EOF");
      var ilen = readI32BE(bytes, st.pos);
      st.pos += 4;
      if (ilen < 0 || st.pos + ilen * 4 > bytes.length) throw new Error("NBT bad int array");
      st.pos += ilen * 4;
      return { type: 11, raw: sliceRaw(bytes, start, st.pos) };
    }
    if (tagType === 12) {
      if (st.pos + 4 > bytes.length) throw new Error("NBT EOF");
      var llen = readI32BE(bytes, st.pos);
      st.pos += 4;
      if (llen < 0 || st.pos + llen * 8 > bytes.length) throw new Error("NBT bad long array");
      st.pos += llen * 8;
      return { type: 12, raw: sliceRaw(bytes, start, st.pos) };
    }
    throw new Error("NBT tag type không hợp lệ: " + tagType);
  }

  function writeNbtPayload(out, tag) {
    if (tag.type === 1) {
      out.push(tag.value & 0xff);
      return;
    }
    if (tag.type === 8) {
      pushNbtString(out, tag.value);
      return;
    }
    if (tag.type === 9) {
      out.push(tag.elemType & 0xff);
      pushI32BE(out, tag.items.length);
      for (var i = 0; i < tag.items.length; i++) {
        writeNbtPayload(out, tag.items[i]);
      }
      return;
    }
    if (tag.type === 10) {
      for (var j = 0; j < tag.entries.length; j++) {
        var e = tag.entries[j];
        out.push(e.tag.type & 0xff);
        pushNbtString(out, e.name);
        writeNbtPayload(out, e.tag);
      }
      out.push(0);
      return;
    }
    if (tag.raw) {
      for (var r = 0; r < tag.raw.length; r++) out.push(tag.raw[r] & 0xff);
      return;
    }
    throw new Error("Không thể ghi NBT tag type " + tag.type);
  }

  function parseServersDatRoot(bytes) {
    if (!bytes || bytes.length < 4) return null;
    try {
      var st = { pos: 0 };
      var rootType = bytes[st.pos++] & 0xff;
      if (rootType !== 10) return null;
      var rlen = readU16BE(bytes, st.pos);
      st.pos += 2;
      if (st.pos + rlen > bytes.length) return null;
      var rootName = utf8Decode(bytes, st.pos, rlen);
      st.pos += rlen;
      var compound = parseNbtPayload(bytes, st, 10, 0);
      return { rootName: rootName, compound: compound };
    } catch (e) {
      return null;
    }
  }

  function getCompoundEntry(compound, name) {
    for (var i = 0; i < compound.entries.length; i++) {
      if (compound.entries[i].name === name) return compound.entries[i];
    }
    return null;
  }

  function setCompoundEntry(compound, name, tag) {
    var existing = getCompoundEntry(compound, name);
    if (existing) {
      existing.tag = tag;
    } else {
      compound.entries.push({ name: name, tag: tag });
    }
  }

  function parseServersDatList(bytes) {
    var parsed = parseServersDatRoot(bytes);
    if (!parsed) return [];
    var srvEntry = getCompoundEntry(parsed.compound, "servers");
    if (!srvEntry || srvEntry.tag.type !== 9 || srvEntry.tag.elemType !== 10) return [];
    var out = [];
    for (var i = 0; i < srvEntry.tag.items.length; i++) {
      var c = srvEntry.tag.items[i];
      var nameE = getCompoundEntry(c, "name");
      var ipE = getCompoundEntry(c, "ip");
      var accE = getCompoundEntry(c, "acceptTextures");
      out.push({
        name: nameE && nameE.tag.type === 8 ? nameE.tag.value : "",
        ip: ipE && ipE.tag.type === 8 ? ipE.tag.value : "",
        acceptTextures: accE && accE.tag.type === 1 ? accE.tag.value : undefined,
      });
    }
    return out;
  }

  function upsertServersDatBytes(existingBytes, serverName, serverIp, acceptTextures) {
    var cleanName = String(serverName || "BowCobble VN");
    var cleanIp = String(serverIp || "play.bowcobble.io.vn:25568").trim();
    var parsed = parseServersDatRoot(existingBytes);
    var rootName = parsed ? parsed.rootName : "";
    var rootCompound = parsed ? parsed.compound : { type: 10, entries: [] };

    var srvEntry = getCompoundEntry(rootCompound, "servers");
    var listTag;
    if (srvEntry && srvEntry.tag.type === 9 && (srvEntry.tag.elemType === 10 || srvEntry.tag.items.length === 0)) {
      listTag = { type: 9, elemType: 10, items: srvEntry.tag.items.slice() };
      srvEntry.tag = listTag;
    } else {
      listTag = { type: 9, elemType: 10, items: [] };
      setCompoundEntry(rootCompound, "servers", listTag);
    }

    var targetIdx = -1;
    var ipLower = cleanIp.toLowerCase();
    for (var i = 0; i < listTag.items.length; i++) {
      var item = listTag.items[i];
      var ipE = getCompoundEntry(item, "ip");
      var nameE = getCompoundEntry(item, "name");
      var itemIp = ipE && ipE.tag.type === 8 ? ipE.tag.value.trim().toLowerCase() : "";
      var itemName = nameE && nameE.tag.type === 8 ? nameE.tag.value.toLowerCase() : "";
      if (itemIp === ipLower || itemName.indexOf("cobblevn") !== -1 || itemName.indexOf("bowcobble") !== -1 || itemIp.indexOf("cobblevn.vn") !== -1 || itemIp.indexOf("bowcobble.io.vn") !== -1) {
        targetIdx = i;
        break;
      }
    }

    var accVal = typeof acceptTextures === "number" ? acceptTextures : 0;
    if (targetIdx >= 0) {
      var existing = listTag.items[targetIdx];
      setCompoundEntry(existing, "name", { type: 8, value: cleanName });
      setCompoundEntry(existing, "ip", { type: 8, value: cleanIp });
      setCompoundEntry(existing, "acceptTextures", { type: 1, value: accVal });
    } else {
      // Đặt CobbleVN lên đầu danh sách Multiplayer cho người chơi thấy ngay
      listTag.items.unshift({
        type: 10,
        entries: [
          { name: "ip", tag: { type: 8, value: cleanIp } },
          { name: "name", tag: { type: 8, value: cleanName } },
          { name: "acceptTextures", tag: { type: 1, value: accVal } },
        ],
      });
    }

    var out = [10];
    pushNbtString(out, rootName);
    writeNbtPayload(out, rootCompound);
    return out;
  }

  function parseCvnpackTrailer(trailerBytes, fileTotalSize) {
    if (!trailerBytes || trailerBytes.length !== 56) {
      return { ok: false, error: "Trailer không đủ 56 byte" };
    }
    var magic = "";
    for (var i = 0; i < 8; i++) magic += String.fromCharCode(trailerBytes[i] & 0xff);
    if (magic !== "CVNPACK1") {
      return { ok: false, error: "Sai chữ ký trailer CVNPACK1" };
    }
    function readU64LE(off) {
      var lo =
        (trailerBytes[off] & 0xff) +
        (trailerBytes[off + 1] & 0xff) * 256 +
        (trailerBytes[off + 2] & 0xff) * 65536 +
        (trailerBytes[off + 3] & 0xff) * 16777216;
      var hi =
        (trailerBytes[off + 4] & 0xff) +
        (trailerBytes[off + 5] & 0xff) * 256 +
        (trailerBytes[off + 6] & 0xff) * 65536 +
        (trailerBytes[off + 7] & 0xff) * 16777216;
      return hi * 4294967296 + lo;
    }
    var payloadOffset = readU64LE(8);
    var payloadLength = readU64LE(16);
    var hex = "";
    for (var h = 24; h < 56; h++) {
      var byteHex = (trailerBytes[h] & 0xff).toString(16);
      hex += byteHex.length === 1 ? "0" + byteHex : byteHex;
    }
    if (payloadOffset + payloadLength + 56 !== Number(fileTotalSize)) {
      return {
        ok: false,
        error:
          "Kích thước payload không khớp (offset=" +
          payloadOffset +
          ", length=" +
          payloadLength +
          ", total=" +
          fileTotalSize +
          ")",
      };
    }
    return {
      ok: true,
      magic: magic,
      payloadOffset: payloadOffset,
      payloadLength: payloadLength,
      sha256: hex,
    };
  }

  return {
    PROFILE_KEY: PROFILE_KEY,
    VERSION_ID: VERSION_ID,
    MANAGED_FILE: MANAGED_FILE,
    COBBLEVN_RP_FILE: COBBLEVN_RP_FILE,
    DEFAULT_SHADER_FILE: DEFAULT_SHADER_FILE,
    ALLOWED_DOWNLOAD_HOSTS: ALLOWED_DOWNLOAD_HOSTS,
    detectMacArch: detectMacArch,
    recommendRamGb: recommendRamGb,
    clampRamGb: clampRamGb,
    buildJavaArgs: buildJavaArgs,
    isAllowedHttpsUrl: isAllowedHttpsUrl,
    resolveRedirectUrl: resolveRedirectUrl,
    normalizeSafeRelPath: normalizeSafeRelPath,
    normalizePreset: normalizePreset,
    selectMrpackEntries: selectMrpackEntries,
    patchOptionsTxtContent: patchOptionsTxtContent,
    patchIrisPropertiesContent: patchIrisPropertiesContent,
    upsertLauncherProfileJson: upsertLauncherProfileJson,
    removeLauncherProfileJson: removeLauncherProfileJson,
    computeObsoleteManagedPaths: computeObsoleteManagedPaths,
    utf8Encode: utf8Encode,
    utf8Decode: utf8Decode,
    parseServersDatList: parseServersDatList,
    upsertServersDatBytes: upsertServersDatBytes,
    parseCvnpackTrailer: parseCvnpackTrailer,
  };
});
