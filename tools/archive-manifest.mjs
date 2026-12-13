#!/usr/bin/env node
// Pins an exact version of an open-weight model so it can be archived and
// restored later: the Hugging Face commit, every file with its size and SHA-256,
// the license, the tokenizer and template files, and (if given) the Ollama build
// that runs on this computer. It never downloads weights and never uploads
// anything: storage needs the owner's approval first (docs/MODEL-ARCHIVE.md).
//
//   node tools/archive-manifest.mjs openai/gpt-oss-20b [--revision <commit>] [--ollama gpt-oss:20b] [--out file.json]
//   node tools/archive-manifest.mjs --verify manifest.json <folder>   # checks downloaded files against it
//   node tools/archive-manifest.mjs --plan manifest.json [--bucket name]  # prints the upload commands, runs nothing
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };

// Files that define how text becomes tokens and how chats are laid out: without
// them, the same weights give different answers.
const TOKENIZER = /(^|\/)(tokenizer\.json|tokenizer_config\.json|tokenizer\.model|special_tokens_map\.json|vocab\.json|merges\.txt|chat_template\.jinja)$/;
const CONFIG = /(^|\/)(config\.json|generation_config\.json|model\.safetensors\.index\.json|params\.json)$/;
const LEGAL = /(^|\/)(LICENSE[^/]*|NOTICE[^/]*|USAGE_POLICY[^/]*|README\.md)$/i;

if (args[0] === "--verify") {
  const m = JSON.parse(fs.readFileSync(args[1], "utf8"));
  const dir = args[2];
  let bad = 0, checked = 0;
  for (const f of m.files) {
    const p = path.join(dir, f.path);
    if (!fs.existsSync(p)) continue;
    const size = fs.statSync(p).size;
    if (size !== f.size) { console.log(`SIZE MISMATCH ${f.path}: ${size} != ${f.size}`); bad++; continue; }
    if (f.sha256) {
      const h = crypto.createHash("sha256");
      await new Promise((res, rej) => fs.createReadStream(p).on("data", (d) => h.update(d)).on("end", res).on("error", rej));
      if (h.digest("hex") !== f.sha256) { console.log(`HASH MISMATCH ${f.path}`); bad++; continue; }
    }
    checked++;
  }
  console.log(bad ? `${bad} files don't match the manifest.` : `${checked} files match the manifest.`);
  process.exit(bad ? 1 : 0);
}

if (args[0] === "--plan") {
  const m = JSON.parse(fs.readFileSync(args[1], "utf8"));
  const bucket = flag("bucket", "<private-bucket>");
  const prefix = `${m.repo}/${m.revision}`;
  console.log(`# Archive plan for ${m.repo} at ${m.revision}: ${m.files.length} files, ${(m.total_bytes / 1e9).toFixed(1)} GB.`);
  console.log("# Nothing below has run. Approve the storage first, then run these yourself.");
  // By default, skip duplicate copies of the weights for other runtimes (gpt-oss
  // ships metal/ and original/ folders); --all keeps everything.
  const skip = args.includes("--all") ? "" : ' --exclude "metal/*" "original/*"';
  const kept = m.files.filter((f) => args.includes("--all") || !/^(metal|original)\//.test(f.path)).reduce((a, f) => a + f.size, 0);
  console.log(`# Keeping ${(kept / 1e9).toFixed(1)} GB${skip ? " (duplicate metal/ and original/ copies skipped; --all keeps them)" : ""}.`);
  console.log(`huggingface-cli download ${m.repo} --revision ${m.revision} --local-dir ./${m.repo.replace("/", "__")}${skip}`);
  console.log(`node tools/archive-manifest.mjs --verify ${args[1]} ./${m.repo.replace("/", "__")}`);
  console.log(`rclone copy ./${m.repo.replace("/", "__")} r2:${bucket}/${prefix} --s3-upload-cutoff 4G --s3-chunk-size 512M --checksum`);
  console.log(`rclone copyto ${args[1]} r2:${bucket}/${prefix}/MANIFEST.json`);
  process.exit(0);
}

const repo = args.find((a) => /^[\w.-]+\/[\w.-]+$/.test(a));
if (!repo) {
  console.log("Usage: node tools/archive-manifest.mjs <org/model> [--revision <commit>] [--ollama <tag>] [--out file.json]");
  process.exit(1);
}
const get = async (url) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} from ${url}`);
  return r.json();
};
const info = await get(`https://huggingface.co/api/models/${repo}${flag("revision") ? `/revision/${flag("revision")}` : ""}`);
const revision = info.sha;
const tree = await get(`https://huggingface.co/api/models/${repo}/tree/${revision}?recursive=true`);
const files = tree.filter((f) => f.type === "file").map((f) => ({
  path: f.path,
  size: f.size,
  // LFS files carry the SHA-256 of their content; small files carry their git blob id.
  ...(f.lfs?.oid ? { sha256: f.lfs.oid } : { git_oid: f.oid }),
}));
const license = info.cardData?.license || (info.tags || []).find((t) => t.startsWith("license:"))?.slice(8) || null;
const manifest = {
  repo,
  revision,
  fetched_at: new Date().toISOString(),
  last_modified: info.lastModified || null,
  license,
  gated: info.gated || false,
  total_bytes: files.reduce((a, f) => a + f.size, 0),
  weights_bytes: files.filter((f) => /\.(safetensors|gguf|bin|pt)$/.test(f.path) && !f.path.includes("/")).reduce((a, f) => a + f.size, 0),
  tokenizer_files: files.filter((f) => TOKENIZER.test(f.path)).map((f) => f.path),
  config_files: files.filter((f) => CONFIG.test(f.path)).map((f) => f.path),
  legal_files: files.filter((f) => LEGAL.test(f.path)).map((f) => f.path),
  files,
};

// The build that actually runs here: Ollama's digest, quantization and settings.
if (flag("ollama")) {
  const base = flag("ollama-url", "http://localhost:11434");
  try {
    const tags = await get(`${base}/api/tags`);
    const t = (tags.models || []).find((m) => m.name === flag("ollama") || m.model === flag("ollama"));
    const show = await (await fetch(`${base}/api/show`, { method: "POST", body: JSON.stringify({ model: flag("ollama") }) })).json();
    const version = await get(`${base}/api/version`).catch(() => ({}));
    manifest.ollama = {
      tag: flag("ollama"),
      digest: t?.digest || null,
      size: t?.size || null,
      details: show.details || null,
      parameters: show.parameters || null,
      template_sha256: show.template ? crypto.createHash("sha256").update(show.template).digest("hex") : null,
      ollama_version: version.version || null,
    };
  } catch (e) {
    manifest.ollama = { tag: flag("ollama"), error: `Ollama not reachable: ${e.message}` };
  }
}

const out = flag("out", `${repo.replace("/", "__")}@${revision.slice(0, 12)}.json`);
fs.writeFileSync(out, JSON.stringify(manifest, null, 1) + "\n");
console.log(`${repo} @ ${revision}: ${files.length} files, ${(manifest.total_bytes / 1e9).toFixed(1)} GB in the repo (${(manifest.weights_bytes / 1e9).toFixed(1)} GB of top-level weights), license ${license || "unknown"}${manifest.gated ? ", gated" : ""}. Wrote ${out}.`);
