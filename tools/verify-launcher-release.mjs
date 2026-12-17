// Verify the exact set that will be sent to GitHub Releases.
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

const [dir, tag, pack] = process.argv.slice(2);
const { version } = JSON.parse(readFileSync(new URL("../launcher/package.json", import.meta.url)));
if (!dir || ![`v${version}`, `launcher-v${version}`].includes(tag)) {
  throw new Error(`Tag ${tag} không khớp launcher ${version}`);
}
const names = ["Windows-Setup.exe", "Mac-arm64.dmg", "Mac-x64.dmg"]
  .map(suffix => `CobbleVN-Launcher-${version}-${suffix}`);
for (const file of readdirSync(dir)) {
  if (/^CobbleVN-Launcher-.*\.(exe|dmg)$/.test(file) && !names.includes(file)) {
    throw new Error(`Bộ cài khác phiên bản trong thư mục phát hành: ${file}`);
  }
}
if (pack) names.push(`BowCobble-Ranked-client-source-${pack}.zip`, `CobbleVN-mobile-${pack}-android-lite.mrpack`);
for (const name of names) {
  const file = join(dir, name);
  if (!statSync(file).size) throw new Error(`Tệp rỗng: ${name}`);
  const expected = readFileSync(file + ".sha256", "utf8").trim().split(/\s+/)[0];
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== expected.toLowerCase()) throw new Error(`Sai SHA-256: ${name}`);
  console.log("OK", name);
}
// The public launcher-only repository does not distribute the private modpack.
if (pack) {
  const { checkPack } = await import("./check-client-distribution.mjs");
  checkPack(readFileSync(join(dir, `CobbleVN-client-${pack}.mrpack`)), {release:true});
  checkPack(readFileSync(join(dir, `CobbleVN-mobile-${pack}-android.mrpack`)), {mobile:true, release:true});
  checkPack(readFileSync(join(dir, `CobbleVN-mobile-${pack}-android-lite.mrpack`)), {mobile:true, release:true});
  for (const name of [`CobbleVN-client-${pack}.mrpack`, `CobbleVN-mobile-${pack}-android.mrpack`,
    `CobbleVN-Setup-${pack}.exe`, `CobbleVN-Setup-${pack}-macOS.zip`,
    "CobbleVN-mobile-controls-pojav.json", "CobbleVN-mobile-controls-zl2.json"]) {
    if (!statSync(join(dir, name)).size) throw new Error(`Tệp rỗng: ${name}`);
  }
}
