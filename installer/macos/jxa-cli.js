/* eslint-disable */
// macOS JXA CLI adapter — runs with built-in /usr/bin/osascript -l JavaScript (zero external runtimes!)
ObjC.import("Foundation");
ObjC.import("stdlib");

function readUtf8(filePath) {
  var fm = $.NSFileManager.defaultManager;
  if (!fm.fileExistsAtPath(filePath)) return null;
  var str = $.NSString.stringWithContentsOfFileEncodingError(filePath, $.NSUTF8StringEncoding, null);
  return str.isNil() ? null : ObjC.unwrap(str);
}

function writeUtf8Atomic(filePath, text) {
  var fm = $.NSFileManager.defaultManager;
  var nsPath = $(filePath);
  var dir = nsPath.stringByDeletingLastPathComponent;
  fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(dir, true, null, null);
  var tmp = filePath + ".tmp-" + Math.floor(Math.random() * 1e9);
  var data = $(String(text)).dataUsingEncoding($.NSUTF8StringEncoding);
  if (!data.writeToFileAtomically(tmp, true)) {
    throw new Error("Không ghi được tệp: " + filePath);
  }
  if (fm.fileExistsAtPath(filePath)) {
    fm.removeItemAtPathError(filePath, null);
  }
  if (!fm.moveItemAtPathToPathError(tmp, filePath, null)) {
    throw new Error("Không đổi tên tệp tạm sang: " + filePath);
  }
}

function readBytes(filePath) {
  var fm = $.NSFileManager.defaultManager;
  if (!fm.fileExistsAtPath(filePath)) return null;
  var data = $.NSData.dataWithContentsOfFile(filePath);
  if (data.isNil()) return null;
  var len = data.length;
  var b64 = ObjC.unwrap(data.base64EncodedStringWithOptions(0));
  return base64ToBytes(b64, len);
}

function writeBytesAtomic(filePath, byteArr) {
  var fm = $.NSFileManager.defaultManager;
  var nsPath = $(filePath);
  var dir = nsPath.stringByDeletingLastPathComponent;
  fm.createDirectoryAtPathWithIntermediateDirectoriesAttributesError(dir, true, null, null);
  var b64 = bytesToBase64(byteArr);
  var data = $.NSData.alloc.initWithBase64EncodedStringOptions(b64, 0);
  var tmp = filePath + ".tmp-" + Math.floor(Math.random() * 1e9);
  if (!data.writeToFileAtomically(tmp, true)) {
    throw new Error("Không ghi được tệp nhị phân: " + filePath);
  }
  if (fm.fileExistsAtPath(filePath)) {
    fm.removeItemAtPathError(filePath, null);
  }
  if (!fm.moveItemAtPathToPathError(tmp, filePath, null)) {
    throw new Error("Không đổi tên tệp nhị phân: " + filePath);
  }
}

var B64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
var B64_LUT = {};
for (var bi = 0; bi < B64_CHARS.length; bi++) B64_LUT[B64_CHARS.charAt(bi)] = bi;

function bytesToBase64(arr) {
  var out = "";
  for (var i = 0; i < arr.length; i += 3) {
    var a = arr[i] & 0xff;
    var hasB = i + 1 < arr.length;
    var hasC = i + 2 < arr.length;
    var b = hasB ? arr[i + 1] & 0xff : 0;
    var c = hasC ? arr[i + 2] & 0xff : 0;
    var n = (a << 16) | (b << 8) | c;
    out +=
      B64_CHARS.charAt((n >> 18) & 63) +
      B64_CHARS.charAt((n >> 12) & 63) +
      (hasB ? B64_CHARS.charAt((n >> 6) & 63) : "=") +
      (hasC ? B64_CHARS.charAt(n & 63) : "=");
  }
  return out;
}

function base64ToBytes(b64, expectedLen) {
  var clean = String(b64 || "").replace(/[^A-Za-z0-9+/=]/g, "");
  var out = [];
  for (var i = 0; i < clean.length; i += 4) {
    var e1 = B64_LUT[clean.charAt(i)] || 0;
    var e2 = B64_LUT[clean.charAt(i + 1)] || 0;
    var c3 = clean.charAt(i + 2);
    var c4 = clean.charAt(i + 3);
    var e3 = c3 === "=" ? 0 : B64_LUT[c3] || 0;
    var e4 = c4 === "=" ? 0 : B64_LUT[c4] || 0;
    var n = (e1 << 18) | (e2 << 12) | (e3 << 6) | e4;
    out.push((n >> 16) & 0xff);
    if (c3 !== "=") out.push((n >> 8) & 0xff);
    if (c4 !== "=") out.push(n & 0xff);
  }
  if (typeof expectedLen === "number" && out.length > expectedLen) {
    out.length = expectedLen;
  }
  return out;
}

function loadCore(corePath) {
  var src = readUtf8(corePath);
  if (!src) throw new Error("Thiếu tệp core.js tại: " + corePath);
  var fn = new Function(src + "\nreturn (typeof CobbleVNMacCore !== 'undefined') ? CobbleVNMacCore : null;");
  var core = fn();
  if (!core) throw new Error("Không khởi tạo được CobbleVNMacCore");
  return core;
}

function printOut(text) {
  var data = $(String(text)).dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
}

function printErr(text) {
  var data = $(String(text) + "\n").dataUsingEncoding($.NSUTF8StringEncoding);
  $.NSFileHandle.fileHandleWithStandardError.writeData(data);
}

function run(argv) {
  try {
    if (!argv || argv.length < 2) {
      printErr("Usage: jxa-cli.js <core.js> <command> [args...]");
      $.exit(2);
    }
    var core = loadCore(String(argv[0]));
    var cmd = String(argv[1]);

    if (cmd === "verify-trailer") {
      var payloadPath = String(argv[2]);
      var attrs = $.NSFileManager.defaultManager.attributesOfItemAtPathError(payloadPath, null);
      if (attrs.isNil()) throw new Error("Không tìm thấy payload: " + payloadPath);
      var totalSize = Number(ObjC.unwrap(attrs.objectForKey($.NSFileSize)));
      if (totalSize < 56) throw new Error("Payload quá nhỏ (<56 byte)");
      var fh = $.NSFileHandle.fileHandleForReadingAtPath(payloadPath);
      if (fh.isNil()) throw new Error("Không mở được payload: " + payloadPath);
      fh.seekToFileOffset(totalSize - 56);
      var tData = fh.readDataOfLength(56);
      fh.closeFile();
      var tB64 = ObjC.unwrap(tData.base64EncodedStringWithOptions(0));
      var tBytes = base64ToBytes(tB64, 56);
      var info = core.parseCvnpackTrailer(tBytes, totalSize);
      if (!info.ok) {
        printErr(info.error);
        $.exit(1);
      }
      printOut(
        info.payloadOffset + "\t" + info.payloadLength + "\t" + info.sha256 + "\t" + totalSize + "\n"
      );
      return;
    }

    if (cmd === "detect-arch") {
      var res = core.detectMacArch(String(argv[2] || ""), String(argv[3] || ""));
      printOut(JSON.stringify(res) + "\n");
      return;
    }

    if (cmd === "recommend-ram") {
      printOut(String(core.recommendRamGb(Number(argv[2] || 0))) + "\n");
      return;
    }

    if (cmd === "check-url") {
      $.exit(core.isAllowedHttpsUrl(String(argv[2] || "")) ? 0 : 1);
    }

    if (cmd === "resolve-redirect") {
      var nextUrl = core.resolveRedirectUrl(String(argv[2] || ""), String(argv[3] || ""));
      if (!nextUrl || !core.isAllowedHttpsUrl(nextUrl)) {
        $.exit(1);
      }
      printOut(nextUrl + "\n");
      return;
    }

    if (cmd === "manifest-field") {
      var mObj = JSON.parse(readUtf8(String(argv[2])) || "{}");
      var key = String(argv[3]);
      var v = mObj[key];
      if (Array.isArray(v) || (v && typeof v === "object")) {
        printOut(JSON.stringify(v) + "\n");
      } else {
        printOut(String(v === undefined || v === null ? "" : v) + "\n");
      }
      return;
    }

    if (cmd === "plan-mrpack") {
      var idxObj = JSON.parse(readUtf8(String(argv[2])) || "{}");
      var plan = core.selectMrpackEntries(idxObj, String(argv[3] || "smooth"));
      var lines = [];
      for (var i = 0; i < plan.entries.length; i++) {
        var e = plan.entries[i];
        lines.push(
          [
            e.path,
            e.sha1,
            e.sha512,
            String(e.fileSize || 0),
            e.required ? "1" : "0",
            e.downloads.join("|"),
          ].join("\t")
        );
      }
      printOut(lines.join("\n") + (lines.length ? "\n" : ""));
      return;
    }

    if (cmd === "plan-meta") {
      var idx2 = JSON.parse(readUtf8(String(argv[2])) || "{}");
      var p2 = core.selectMrpackEntries(idx2, String(argv[3] || "smooth"));
      printOut(
        JSON.stringify({
          preset: p2.preset,
          count: p2.entries.length,
          hdPacks: p2.hdPacks,
          shaderPack: p2.shaderPack,
          enableShaders: p2.enableShaders,
          skippedOptional: p2.skippedOptional,
        }) + "\n"
      );
      return;
    }

    if (cmd === "patch-options") {
      var optPath = String(argv[2]);
      var hdArr = JSON.parse(String(argv[3] || "[]"));
      var preset = String(argv[4] || "smooth");
      var oldOpt = readUtf8(optPath) || "";
      writeUtf8Atomic(optPath, core.patchOptionsTxtContent(oldOpt, hdArr, preset));
      return;
    }

    if (cmd === "patch-iris") {
      var irisPath = String(argv[2]);
      var enable = String(argv[3]) === "true";
      var shader = String(argv[4] || "");
      var oldIris = readUtf8(irisPath) || "";
      writeUtf8Atomic(irisPath, core.patchIrisPropertiesContent(oldIris, enable, shader));
      return;
    }

    if (cmd === "patch-servers") {
      var srvPath = String(argv[2]);
      var srvName = String(argv[3]);
      var srvIp = String(argv[4]);
      var existing = readBytes(srvPath);
      var updated = core.upsertServersDatBytes(existing, srvName, srvIp, 0);
      writeBytesAtomic(srvPath, updated);
      return;
    }

    if (cmd === "upsert-profile") {
      var jsonPath = String(argv[2]);
      var versionId = String(argv[3]);
      var displayName = String(argv[4]);
      var gameDir = String(argv[5]);
      var ramGb = Number(argv[6] || 4);
      var createIfMissing = String(argv[7]) === "true";
      var ts = String(argv[8] || "bak");
      var fm2 = $.NSFileManager.defaultManager;
      var existed = fm2.fileExistsAtPath(jsonPath);
      if (!existed && !createIfMissing) {
        printOut("SKIP\n");
        return;
      }
      var backupPath = "";
      var oldText = "";
      if (existed) {
        backupPath = jsonPath + ".bak-" + ts;
        fm2.copyItemAtPathToPathError(jsonPath, backupPath, null);
        oldText = readUtf8(jsonPath) || "";
      }
      var nextText = core.upsertLauncherProfileJson(oldText, {
        versionId: versionId,
        displayName: displayName,
        gameDir: gameDir,
        ramGb: ramGb,
      });
      writeUtf8Atomic(jsonPath, nextText);
      printOut((existed ? "UPDATED" : "CREATED") + "\t" + backupPath + "\n");
      return;
    }

    if (cmd === "remove-profile") {
      var rpPath = String(argv[2]);
      var createdByUs = String(argv[3]) === "true";
      var bakPath = String(argv[4] || "");
      var fm3 = $.NSFileManager.defaultManager;
      if (!fm3.fileExistsAtPath(rpPath)) return;
      var cur = readUtf8(rpPath) || "";
      var out = core.removeLauncherProfileJson(cur, createdByUs);
      if (out.parseError && bakPath && fm3.fileExistsAtPath(bakPath)) {
        fm3.removeItemAtPathError(rpPath, null);
        fm3.copyItemAtPathToPathError(bakPath, rpPath, null);
        return;
      }
      if (out.deleteFile) {
        fm3.removeItemAtPathError(rpPath, null);
      } else if (out.changed) {
        writeUtf8Atomic(rpPath, out.content);
      }
      return;
    }

    if (cmd === "diff-obsolete") {
      var prevDoc = JSON.parse(readUtf8(String(argv[2])) || "{}");
      var nextMap = {};
      var tsv = readUtf8(String(argv[3])) || "";
      var tLines = tsv.split("\n");
      for (var t = 0; t < tLines.length; t++) {
        if (!tLines[t]) continue;
        var cols = tLines[t].split("\t");
        if (cols[0]) nextMap[cols[0]] = true;
      }
      var obs = core.computeObsoleteManagedPaths(prevDoc, nextMap);
      var outL = [];
      for (var o = 0; o < obs.length; o++) outL.push(obs[o].path + "\t" + obs[o].sha1);
      printOut(outL.join("\n") + (outL.length ? "\n" : ""));
      return;
    }

    if (cmd === "write-managed") {
      var outPath = String(argv[2]);
      var metaObj = JSON.parse(String(argv[3] || "{}"));
      var filesTsv = readUtf8(String(argv[4])) || "";
      var mirroredTxt = argv[5] ? readUtf8(String(argv[5])) || "" : "";
      var fMap = {};
      var fl = filesTsv.split("\n");
      for (var fi = 0; fi < fl.length; fi++) {
        if (!fl[fi]) continue;
        var fc = fl[fi].split("\t");
        if (fc[0]) fMap[fc[0]] = { sha1: fc[1] || "", source: fc[2] || "mrpack" };
      }
      var mArr = [];
      var ml = mirroredTxt.split("\n");
      for (var mi = 0; mi < ml.length; mi++) {
        if (ml[mi]) mArr.push(ml[mi]);
      }
      metaObj.schemaVersion = 1;
      metaObj.installedAtUtc = new Date().toISOString();
      metaObj.files = fMap;
      metaObj.mirroredFiles = mArr;
      writeUtf8Atomic(outPath, JSON.stringify(metaObj, null, 2) + "\n");
      return;
    }

    if (cmd === "normalize-rel") {
      var norm = core.normalizeSafeRelPath(String(argv[2] || ""));
      if (!norm) $.exit(1);
      printOut(norm + "\n");
      return;
    }

    printErr("Lệnh không hỗ trợ: " + cmd);
    $.exit(2);
  } catch (err) {
    printErr(String(err && err.message ? err.message : err));
    $.exit(1);
  }
}
