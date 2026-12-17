// Launch a real application bundle so the OS uses the same name and icon as the release.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import builder from "electron-builder";

const projectDir = fileURLToPath(new URL("../", import.meta.url));
const platform = builder.Platform.current();
let executable;
await builder.build({
  projectDir,
  targets: platform.createTarget("dir", builder.archFromString(process.arch)),
  publish: "never",
  config: {
    directories: { output: "../dist/preview" },
    afterPack({ appOutDir, packager }) {
      const name = packager.appInfo.productFilename;
      if (process.platform === "darwin") {
        executable = path.join(appOutDir, name + ".app", "Contents", "MacOS", name);
      } else {
        executable = path.join(appOutDir, process.platform === "win32" ? name + ".exe" : packager.executableName);
      }
    },
  },
});

if (!executable) throw new Error("Chưa tạo được ứng dụng BowCobble");
const child = spawn(executable, process.argv.slice(2), { stdio: "inherit" });
child.on("exit", code => { process.exitCode = code ?? 1; });
