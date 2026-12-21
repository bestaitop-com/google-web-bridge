import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CLI_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.resolve(LIB_DIR, "../../package.json"), "utf8")).version || "1.2.1";
  } catch {
    return "1.2.1";
  }
})();

// Options that always consume the following argv token as a value (even if that value begins with "--" or "---").
export const VALUE_OPTIONS = new Set([
  "prompt", "prompt-file", "text", "lyrics", "out", "out-dir", "download-dir", "repo", "name", "format",
  "gdrive-folder", "folder", "folder-url", "channel", "url", "id", "file-name", "filename",
  "source", "target", "backup-dir", "only", "key", "value", "surface", "prefix",
  "session", "sessions", "wait-mode", "mode", "model", "thinking", "tool", "file", "ref", "jsonl",
  "timeout", "upload-timeout", "max-reset-wait", "poll", "max-poll", "stall-timeout", "dr-stall-timeout", "dr-chart-stall-timeout", "stall-reload-ms", "idle-min",
  "max-page-error-retries", "max-stall-reloads", "auto-out-threshold", "preview",
  "min-responses", "decision", "expect", "index", "types", "match",
  "aspect", "res", "count", "max-credits", "cutout-mode", "white-border",
  "video-mode", "duration", "quality", "image", "json-file", "from-step-output",
  "out-raw", "bg-mode", "threshold", "tolerance", "feather", "pad", "border-color",
  "bgm", "bgm-segments", "bgm-start", "loop-xfade", "vo", "sfx",
  "bgm-trim-db", "sfx-trim-db", "vo-target-lufs", "max-shard-bytes",
  "max-file-bytes", "max-txt-file-bytes", "extra-ignore", "concurrency",
]);

export function parseArgs(argv) {
  const cmd = argv[0] || "help";
  const opts = {};
  const positionals = [];
  let afterDoubleDash = false;
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (afterDoubleDash) {
      positionals.push(tok);
      continue;
    }
    if (tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      let key;
      let val;
      if (eq !== -1) {
        key = tok.slice(2, eq);
        val = tok.slice(eq + 1);
      } else {
        key = tok.slice(2);
        const nxt = argv[i + 1];
        if (nxt !== undefined && (VALUE_OPTIONS.has(key) || !nxt.startsWith("--"))) {
          val = nxt;
          i++;
        } else {
          val = true;
        }
      }
      if (key in opts) {
        opts[key] = Array.isArray(opts[key]) ? [...opts[key], val] : [opts[key], val];
      } else {
        opts[key] = val;
      }
    } else {
      positionals.push(tok);
    }
  }
  return { cmd, opts, positionals };
}

export const asBool = (v, def = false) => {
  if (v === undefined) return def;
  if (typeof v === "boolean") return v;
  return !["false", "0", "no", "off"].includes(String(v).toLowerCase());
};
export const asNum = (v, def = undefined) => (v === undefined ? def : Number(v));
export const asList = (v) => (v === undefined ? [] : Array.isArray(v) ? v : String(v).split(",").filter(Boolean));
export const asPathList = (v) =>
  v === undefined
    ? []
    : Array.isArray(v)
      ? v.filter((x) => typeof x === "string" && x.length > 0)
      : typeof v === "string" && v.length > 0
        ? [v]
        : [];

function stripUtf8Bom(text) {
  return typeof text === "string" && text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function resolvePromptOption(opts = {}, { readFileSync = fs.readFileSync, readStdinSync = () => fs.readFileSync(0, "utf8") } = {}) {
  const promptFile = opts["prompt-file"];
  const rawPrompt = opts.prompt;
  if (promptFile !== undefined && promptFile !== false) {
    if (rawPrompt !== undefined && rawPrompt !== false && rawPrompt !== "-") {
      throw new Error("Specify either --prompt or --prompt-file, not both.");
    }
    const text = promptFile === "-" ? readStdinSync() : readFileSync(path.resolve(String(promptFile)), "utf8");
    return stripUtf8Bom(text);
  }
  if (rawPrompt === "-") {
    return stripUtf8Bom(readStdinSync());
  }
  return rawPrompt;
}
