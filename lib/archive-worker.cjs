const path = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");
const SevenZip = require("7z-wasm");

(async () => {
  const output = [];
  const errors = [];
  let exitCode = 0;
  try {
    const sevenZip = await SevenZip({
      stdout: (value) => { if (value !== null) output.push(value); },
      stderr: (value) => { if (value !== null) errors.push(value); },
      quit: (code) => { exitCode = code; }
    });
    const originalChmod = sevenZip.FS.chmod;
    sevenZip.FS.chmod = function (target, mode, dontFollow) {
      if (mode) originalChmod(target, mode, dontFollow);
    };

    if (workerData.type === "list") {
      const archiveDir = path.dirname(workerData.archivePath);
      const archiveBase = path.basename(workerData.archivePath);
      sevenZip.FS.mkdir("/in");
      sevenZip.FS.mount(sevenZip.NODEFS, { root: archiveDir }, "/in");
      sevenZip.callMain(["l", "-slt", "--", `/in/${archiveBase}`]);
    } else if (workerData.type === "extract") {
      const entryPath = String(workerData.entryPath ?? "");
      if (!entryPath || entryPath.startsWith("-") || entryPath.startsWith("@") || entryPath.includes("\0")) {
        throw new Error("압축 파일 내부 경로가 올바르지 않습니다.");
      }
      const archiveDir = path.dirname(workerData.archivePath);
      const archiveBase = path.basename(workerData.archivePath);
      sevenZip.FS.mkdir("/in");
      sevenZip.FS.mkdir("/out");
      sevenZip.FS.mount(sevenZip.NODEFS, { root: archiveDir }, "/in");
      sevenZip.FS.mount(sevenZip.NODEFS, { root: workerData.outputPath }, "/out");
      sevenZip.callMain(["x", `/in/${archiveBase}`, "-o/out", "-y", "--", entryPath]);
    } else if (workerData.type === "create") {
      const outputDir = path.dirname(workerData.outputPath);
      const outputBase = path.basename(workerData.outputPath);
      if (!outputBase || outputBase.startsWith("-") || outputBase.startsWith("@") || outputBase.includes("\0")) {
        throw new Error("압축 파일 이름이 올바르지 않습니다.");
      }
      sevenZip.FS.mkdir("/src");
      sevenZip.FS.mkdir("/out");
      sevenZip.FS.mount(sevenZip.NODEFS, { root: workerData.sourcePath }, "/src");
      sevenZip.FS.mount(sevenZip.NODEFS, { root: outputDir }, "/out");
      sevenZip.FS.chdir("/src");
      sevenZip.callMain(["a", "-t7z", "--", `/out/${outputBase}`, "."]);
    } else {
      throw new Error("지원하지 않는 압축 작업입니다.");
    }

    if (exitCode !== 0) throw new Error(Buffer.from(errors).toString("utf8") || "압축 파일을 읽지 못했습니다.");
    parentPort.postMessage({ output: Buffer.from(output).toString("utf8"), ok: true });
  } catch (error) {
    parentPort.postMessage({ error: error instanceof Error ? error.message : "압축 파일을 읽지 못했습니다.", ok: false });
  } finally {
    parentPort.close();
  }
})();
