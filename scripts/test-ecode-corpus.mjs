import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = path.join(root, ".tmp");
const options = new Map();
const usage = "用法：npm run test:ecode-corpus -- [--sample-dir <解包工程目录>] [--module-file <配对的.ec文件>] [--program-file <独立.e文件>] [--e-root <含e.exe的易语言目录>] [--roundtrip-edit]";
for (let index = 2; index < process.argv.length; index += 1) {
  const name = process.argv[index];
  if (name === "--roundtrip-edit") {
    if (options.has(name)) throw new Error(`无效或重复参数：${name}`);
    options.set(name, true);
    continue;
  }
  if (!name.startsWith("--") || !process.argv[index + 1] || process.argv[index + 1].startsWith("--")) {
    throw new Error(usage);
  }
  if (!["--sample-dir", "--module-file", "--program-file", "--e-root"].includes(name) || options.has(name)) {
    throw new Error(`无效或重复参数：${name}`);
  }
  options.set(name, path.resolve(process.argv[++index]));
}

const sampleDir = options.get("--sample-dir") ?? process.env.EAGENT_EPACKAGER_SAMPLE;
const moduleFile = options.get("--module-file");
const programFile = options.get("--program-file");
const eRoot = options.get("--e-root");
const roundtripEdit = options.has("--roundtrip-edit");
if (!sampleDir && !programFile) throw new Error(`请指定真实工程目录或 .e 文件。${usage}`);
if (eRoot && !programFile) throw new Error("--e-root 只能与 --program-file 一起使用");
if (roundtripEdit && (!programFile || !eRoot)) throw new Error("--roundtrip-edit 需要同时指定 --program-file 和 --e-root");

const ePackagerArgs = (...args) => [...(eRoot ? ["--e-dir", eRoot] : []), ...args];

async function md5(file) {
  return createHash("md5").update(await readFile(file)).digest("hex");
}

async function verifyRecordedSource(projectDir, sourceFileName) {
  const infoPath = path.join(projectDir, "info.json");
  const nativeSourcePath = path.join(projectDir, "project", ".native_source.bin");
  const [info, nativeSource] = await Promise.all([
    readFile(infoPath, "utf8").then(text => JSON.parse(text.replace(/^\uFEFF/, ""))),
    readFile(nativeSourcePath),
  ]);
  const hash = createHash("md5").update(nativeSource).digest("hex");
  if (info.sourceMd5?.toLowerCase() !== hash || info.sourceSize !== nativeSource.length) {
    throw new Error(`工程原生快照与 info.json 身份记录不一致：${projectDir}`);
  }
  if (sourceFileName && info.sourceFileName?.toLowerCase() !== path.basename(sourceFileName).toLowerCase()) {
    throw new Error(`工程记录的模块文件名与输入不一致：${info.sourceFileName}`);
  }
  return { info, hash };
}

async function runCargoSampleTest(testName, envName, sampleDir, mapOutput) {
  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn("cargo", [
      "test", "--offline", "--locked", "--lib",
      "--manifest-path", "src-tauri/Cargo.toml",
      testName, "--", "--ignored", "--nocapture",
    ], {
      cwd: root,
      env: { ...process.env, [envName]: sampleDir, EAGENT_ECODE_MAP_OUTPUT: mapOutput },
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", code => resolve(code ?? 1));
  });
  if (exitCode !== 0) throw new Error(`${testName} failed with exit code ${exitCode}`);
}

async function runTool(executable, args, cwd) {
  return new Promise((resolve, reject) => {
    const output = [];
    let pending = "";
    let decodeWarnings = 0;
    const child = spawn(executable, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const collect = chunk => {
      const lines = (pending + chunk.toString("utf8")).split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.includes("control_property_decode_failed")) decodeWarnings += 1;
        if (/^(unpack:|validate:|files=|错误：|error:)/i.test(line)) output.push(line);
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", reject);
    child.once("exit", code => {
      if (pending.includes("control_property_decode_failed")) decodeWarnings += 1;
      if (pending && /^(unpack:|validate:|files=|错误：|error:)/i.test(pending)) output.push(pending);
      if ((code ?? 1) !== 0) reject(new Error(`${path.basename(executable)} exited ${code}\n${output.join("\n")}`));
      else resolve({ output, decodeWarnings });
    });
  });
}

async function compileProgram(sourceFile, easyLanguageRoot, outputFile, cwd) {
  const eide = path.join(easyLanguageRoot, "e.exe");
  await stat(eide);
  const ecl = path.join(root, "src-tauri", "resources", "eagent-tools", "ecl", "ecl.exe");
  const result = await new Promise((resolve, reject) => {
    const child = spawn(ecl, ["make", sourceFile, outputFile, "-epath", eide, "-nologo", "-s"], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", data => stdout.push(data));
    child.stderr.on("data", data => stderr.push(data));
    child.once("error", reject);
    child.once("close", code => resolve({ code: code ?? 1, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) }));
  });
  const output = Buffer.concat([result.stdout, result.stderr]);
  await import("node:fs/promises").then(fs => fs.writeFile(path.join(cwd, "ecl-compile.log"), output));
  const text = new TextDecoder("gbk").decode(output);
  const exe = await readFile(outputFile);
  const peHeaderOffset = exe.length >= 64 ? exe.readUInt32LE(0x3c) : -1;
  const validPe = exe[0] === 0x4d && exe[1] === 0x5a
    && peHeaderOffset >= 64
    && peHeaderOffset + 4 <= exe.length
    && exe.subarray(peHeaderOffset, peHeaderOffset + 4).equals(Buffer.from([0x50, 0x45, 0x00, 0x00]));
  const compilerReportedSuccess = text.includes("程序代码编译成功") && /写出可执行文件[\s\S]*成功/.test(text);
  if (!validPe || ![0, 1].includes(result.code) || result.code === 1 && !compilerReportedSuccess) {
    throw new Error(`ecl 编译未通过，exit=${result.code}，PE=${validPe}\n${text.slice(-4000)}`);
  }
  console.log(`PASS ECL compiled a PE file (${exe.length} bytes, exit=${result.code})`);
}

async function listFiles(directory, prefix = "") {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listFiles(path.join(directory, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

async function windowStructure(projectDir) {
  const files = await listFiles(projectDir);
  const xml = {};
  const bindings = {};
  for (const relative of files) {
    if (/(^|\/)src\/.*\.xml$/i.test(relative)) {
      xml[relative] = createHash("sha256").update(await readFile(path.join(projectDir, ...relative.split("/")))).digest("hex");
    }
    if (/(^|\/)project\/_meta\.json$/i.test(relative)) {
      const metadata = JSON.parse((await readFile(path.join(projectDir, ...relative.split("/")), "utf8")).replace(/^\uFEFF/, ""));
      if (Array.isArray(metadata.windowBindings)) bindings[relative] = metadata.windowBindings;
    }
  }
  return { xml, bindings };
}

async function verifyEditedRoundtrip(sourceProject, easyLanguageRoot, tempDir, label) {
  const metadata = JSON.parse((await readFile(path.join(sourceProject, "project/_meta.json"), "utf8")).replace(/^\uFEFF/, ""));
  const source = metadata.sourceFiles?.find(item => typeof item.relativePath === "string"
    && /^src\//i.test(item.relativePath.replaceAll("\\", "/"))
    && /\.txt$/i.test(item.relativePath));
  if (!source) throw new Error("解包工程 _meta.json 未列出可编辑的 src/*.txt 文件");
  const sourceRelative = source.relativePath.replaceAll("\\", "/");
  const sourcePath = path.join(sourceProject, ...sourceRelative.split("/"));
  const originalSource = await readFile(sourcePath);
  const newline = originalSource.includes(Buffer.from("\r\n")) ? Buffer.from("\r\n") : Buffer.from("\n");
  const endsWithNewline = originalSource.subarray(-newline.length).equals(newline);
  const editedSource = Buffer.concat(endsWithNewline
    ? [originalSource, newline]
    : [originalSource, newline, newline]);
  await writeFile(sourcePath, editedSource);

  const beforeWindows = await windowStructure(sourceProject);
  const validate = await runTool(path.join(root, "src-tauri", "resources", "eagent-tools", "e-packager", "e-packager.exe"),
    ePackagerArgs("validate", sourceProject, "--level", "semantic"), tempDir);
  for (const line of validate.output) console.log(line);
  const modifiedE = path.join(tempDir, `${label}-modified.e`);
  const pack = await runTool(path.join(root, "src-tauri", "resources", "eagent-tools", "e-packager", "e-packager.exe"),
    ePackagerArgs("pack", sourceProject, modifiedE), tempDir);
  for (const line of pack.output) console.log(line);

  const modifiedProject = path.join(tempDir, `${label}-modified-unpacked`);
  const unpack = await runTool(path.join(root, "src-tauri", "resources", "eagent-tools", "e-packager", "e-packager.exe"),
    ePackagerArgs("unpack", modifiedE, modifiedProject, "--no-tool-output"), tempDir);
  for (const line of unpack.output) console.log(line);
  const roundtripped = await readFile(path.join(modifiedProject, ...sourceRelative.split("/")));
  assert.deepEqual(roundtripped, editedSource, "the minimal text edit must survive .e pack/unpack");
  assert.deepEqual(await windowStructure(modifiedProject), beforeWindows,
    "window XML and event-binding metadata must survive the edited .e roundtrip unchanged");

  const executable = path.join(tempDir, `${label}-modified.exe`);
  await compileProgram(modifiedE, easyLanguageRoot, executable, tempDir);
  console.log(`PASS edited roundtrip retained ${sourceRelative}, ${Object.keys(beforeWindows.xml).length} window XML file(s), and event bindings`);
}

async function analyzeRealMap(mapFile, label, tempDir) {
  const projectMap = JSON.parse(await readFile(mapFile, "utf8"));
  globalThis.__ecodeCorpusMap = projectMap;
  globalThis.__ecodeCorpusInvoke = async (command, args) => {
    if (command === "summarize_ecode_project_for_agent") return structuredClone(globalThis.__ecodeCorpusMap);
    if (command !== "read_text_file_for_agent") throw new Error(`Unexpected IPC command ${command}`);
    const requested = String(args.filePath).replace(/^\\\\\?\\/, "");
    const bytes = await readFile(requested);
    let content = bytes.toString("utf8");
    if (content.includes("\ufffd")) content = new TextDecoder("gbk").decode(bytes);
    const chars = Array.from(content);
    const start = args.startChar ?? 0;
    const end = Math.min(chars.length, start + (args.maxChars ?? 6000));
    const page = chars.slice(start, end).join("");
    return {
      path: requested,
      content: page,
      encoding: "UTF-8",
      bytes: bytes.length,
      truncated: end < chars.length,
      code_hash: createHash("sha256").update(bytes).digest("hex"),
      start_char: start,
      returned_chars: Array.from(page).length,
      total_chars: chars.length,
      next_start_char: end < chars.length ? end : null,
      total_lines: content.split("\n").length,
      is_partial: false,
    };
  };

  const bundlePath = path.join(tempDir, `ecode-analysis-${label}.mjs`);
  await build({
    entryPoints: [path.join(root, "src/services/agent/ecode-analysis.ts")],
    outfile: bundlePath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    plugins: [{
      name: "real-ecode-corpus-tauri",
      setup(builder) {
        builder.onResolve({ filter: /^@tauri-apps\/api\/core$/ }, () => ({ path: "tauri", namespace: "corpus" }));
        builder.onLoad({ filter: /.*/, namespace: "corpus" }, () => ({
          contents: "export async function invoke(command, args) { return globalThis.__ecodeCorpusInvoke(command, args); }",
          loader: "js",
        }));
      },
    }],
  });
  const api = await import(`${pathToFileURL(bundlePath).href}?v=${Date.now()}`);
  const analysis = await api.analyzeECodeProjectContent(projectMap.ecode_dir, true, null);
  assert(analysis.metrics.analyzed_file_count > 0, `${label} did not analyze source files`);
  assert.equal(analysis.coverage.failed_paths.length, 0, `${label} source reads failed`);
  const context = await api.buildECodeContextPack(projectMap.ecode_dir, "窗口事件与模块依赖", true, 20, 10, undefined, 40);
  assert(context.files.length > 0, `${label} produced no focused context files`);
  console.log(`PASS real ECode analysis ${label}: analyzed=${analysis.metrics.analyzed_file_count}, coverage=${analysis.coverage.complete ? "complete" : "partial"}, dependencies=${analysis.impact.dependencies.length}, event_bindings=${analysis.impact.event_bindings.length}`);
}

await mkdir(tempRoot, { recursive: true });
const tempDir = await mkdtemp(path.join(tempRoot, "ecode-corpus-"));
try {
  const ePackager = path.join(root, "src-tauri", "resources", "eagent-tools", "e-packager", "e-packager.exe");
  if (sampleDir) {
    const projectInfo = await verifyRecordedSource(sampleDir);
    for (const relative of ["src", "project/_meta.json"]) await stat(path.join(sampleDir, relative));
    console.log(`PASS exported project identity ${projectInfo.hash} (${projectInfo.info.sourceSize} bytes)`);

    if (moduleFile) {
      const entries = await readdir(path.join(sampleDir, "ecom"), { withFileTypes: true });
      const matches = [];
      for (const entry of entries.filter(item => item.isDirectory())) {
        const candidate = path.join(sampleDir, "ecom", entry.name);
        try { matches.push({ candidate, ...await verifyRecordedSource(candidate, moduleFile) }); }
        catch (error) { if (error?.code !== "ENOENT") throw error; }
      }
      assert.equal(matches.length, 1, `配对的模块工程应有一个，实际找到 ${matches.length}`);
      if (await md5(moduleFile) !== matches[0].hash) throw new Error("输入 .ec 与 ecom 工程的原生快照哈希不一致");
      console.log(`PASS module identity ${matches[0].info.sourceFileName} (${matches[0].info.sourceSize} bytes)`);
    }

    const mapOutput = path.join(tempDir, "module-project-map.json");
    console.log("Running the read-only native ECode project scan against the external project.");
    await runCargoSampleTest("scans_real_epackager_sample", "EAGENT_EPACKAGER_SAMPLE", sampleDir, mapOutput);
    await analyzeRealMap(mapOutput, "module-project", tempDir);
  }

  if (programFile) {
    if (process.platform !== "win32" || path.extname(programFile).toLowerCase() !== ".e") {
      throw new Error("--program-file requires a Windows .e project file");
    }
    const sourceHash = await md5(programFile);
    const unpackDir = path.join(tempDir, "program-unpacked");
    const unpack = await runTool(ePackager, ePackagerArgs("unpack", programFile, unpackDir, "--no-tool-output"), tempDir);
    const warningCount = unpack.decodeWarnings;
    for (const line of unpack.output) console.log(line);
    if (warningCount) console.log(`e-packager reported ${warningCount} custom-control property decode warnings during unpack.`);
    const validation = await runTool(ePackager, ePackagerArgs("validate", unpackDir, "--level", "semantic"), tempDir);
    for (const line of validation.output) console.log(line);
    if (await md5(programFile) !== sourceHash) throw new Error("Input .e changed during unpack/validation");
    console.log(`PASS source .e remained unchanged (${sourceHash})`);

    if (eRoot) {
      const compileSource = path.join(tempDir, "program-source.e");
      await copyFile(programFile, compileSource);
      await compileProgram(compileSource, eRoot, path.join(tempDir, "compiled-program.exe"), tempDir);
      if (await md5(programFile) !== sourceHash) throw new Error("Input .e changed during compilation");
    }

    if (roundtripEdit) {
      await verifyEditedRoundtrip(unpackDir, eRoot, tempDir, "program");
      if (await md5(programFile) !== sourceHash) throw new Error("Input .e changed during edited roundtrip validation");
    }

    const mapOutput = path.join(tempDir, "program-project-map.json");
    console.log("Running the read-only native ECode project scan against the temporary export.");
    await runCargoSampleTest("scans_real_epackager_program_sample", "EAGENT_EPACKAGER_PROGRAM_SAMPLE", unpackDir, mapOutput);
    await analyzeRealMap(mapOutput, "program", tempDir);
  }
} finally {
  const tempRootPath = path.resolve(tempRoot);
  const tempPath = path.resolve(tempDir);
  const relative = path.relative(tempRootPath, tempPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Refusing to remove unexpected corpus temp path ${tempPath}`);
  }
  await rm(tempPath, { recursive: true, force: true });
}
