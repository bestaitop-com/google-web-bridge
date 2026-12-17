import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadConfigSync } from "./state.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS_DIR = path.resolve(__dirname, "../../scripts");
function resolvePythonBin() {
  return process.env.GWB_PYTHON_BIN || loadConfigSync().pythonBin || (process.platform === "win32" ? "python" : "python3");
}
const PY_ENV = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };

export async function runStandeeCutout({
  image,
  jsonFile,
  fromStepOutput,
  outRaw,
  outCutout,
  bgMode = "auto",
  threshold = 240,
  tolerance = 16.0,
  feather = 1.25,
  trim = true,
  pad = 8,
  whiteBorder = 0,
  borderColor = "#FBF8F1",
  tightPreset = false,
  forStandeeFactory = false,
}) {
  const script = path.join(SCRIPTS_DIR, "prep_standee_cutout.py");
  const args = [script, "--out-cutout", path.resolve(outCutout), "--bg-mode", bgMode];
  if (image) args.push("--image", path.resolve(image));
  if (jsonFile) args.push("--json-file", path.resolve(jsonFile));
  if (fromStepOutput) args.push("--from-step-output", path.resolve(fromStepOutput));
  if (outRaw) args.push("--out-raw", path.resolve(outRaw));
  args.push("--threshold", String(threshold));
  args.push("--tolerance", String(tolerance));
  args.push("--feather", String(feather));
  args.push(trim ? "--trim" : "--no-trim");
  args.push("--pad", String(pad));
  args.push("--white-border", String(whiteBorder));
  args.push("--border-color", borderColor);
  if (tightPreset || forStandeeFactory) args.push("--tight-preset");

  const { stdout } = await execFileAsync(resolvePythonBin(), args, { maxBuffer: 10 * 1024 * 1024, windowsHide: true, env: PY_ENV });
  return JSON.parse(stdout.trim());
}

export async function runAudioMaster({
  bgm,
  bgmSegments,
  bgmStart = 0,
  loopXfade = 2.5,
  vo,
  sfx,
  duration,
  out,
  bgmTrimDb = -14.0,
  sfxTrimDb = -4.2,
  voTargetLufs = -15.0,
  bgmOnly = false,
  keepTemp = false,
}) {
  const script = path.join(SCRIPTS_DIR, "master_flowmusic_bgm.py");
  const args = [
    script,
    "--duration", String(duration),
    "--out", path.resolve(out),
    "--bgm-start", String(bgmStart),
    "--loop-xfade", String(loopXfade),
    "--bgm-trim-db", String(bgmTrimDb),
    "--sfx-trim-db", String(sfxTrimDb),
    "--vo-target-lufs", String(voTargetLufs),
  ];
  if (bgm) args.push("--bgm", path.resolve(bgm));
  if (bgmSegments) args.push("--bgm-segments", path.resolve(bgmSegments));
  if (vo) args.push("--vo", path.resolve(vo));
  if (sfx) args.push("--sfx", path.resolve(sfx));
  if (bgmOnly) args.push("--bgm-only");
  if (keepTemp) args.push("--keep-temp");

  const { stdout } = await execFileAsync(resolvePythonBin(), args, { maxBuffer: 10 * 1024 * 1024, windowsHide: true, env: PY_ENV });
  return JSON.parse(stdout.trim());
}
