# Archiving exact model versions (investigation)

**Status:** a plan and a tool. No storage has been bought and nothing has been uploaded. That needs the site owner's approval.

## Why

Hosted models get retired, renamed or changed without notice, and public hubs can remove a model. If cuckulous depends on a model as a second opinion, we want the **exact** version we tested, so we can run it again on our own hardware. That means the same weights, the same tokenizer and chat template, and the same settings.

## What to keep for each model

| Item | Where it comes from | Why |
|---|---|---|
| Weights (safetensors), the exact files run | Hugging Face at a pinned **commit** | the model itself |
| The GGUF build run locally (Ollama) and its **digest** | `ollama show`, `/api/tags` | the quantized build we actually measured |
| Tokenizer and chat template (`tokenizer.json`, `tokenizer_config.json`, `special_tokens_map.json`, `chat_template.jinja`) | same commit | same text in, same tokens; same chat layout |
| `config.json`, `generation_config.json`, the weights index | same commit | architecture and default sampling |
| `LICENSE`, any `NOTICE` or `USAGE_POLICY`, the model card | same commit | the terms we keep the copy under |
| SHA-256 of every file | the Hugging Face API (`lfs.oid`, checked against the downloaded bytes) | proves the copy is unchanged |
| Runtime: vLLM, llama.cpp or Ollama version and launch flags | our runbook | the same model on a different runtime can answer differently |
| A few test prompts with expected answers at temperature 0 | our benchmark | a quick check that a restore behaves the same |

`tools/archive-manifest.mjs` gathers all of this metadata, without downloading weights:

```bash
node tools/archive-manifest.mjs openai/gpt-oss-20b --ollama gpt-oss:20b --out docs/archive/openai__gpt-oss-20b.json
```

```bash
node tools/archive-manifest.mjs --plan docs/archive/openai__gpt-oss-20b.json --bucket <bucket>
```

```bash
node tools/archive-manifest.mjs --verify docs/archive/openai__gpt-oss-20b.json ./openai__gpt-oss-20b
```

- The first command writes the manifest. `docs/archive/openai__gpt-oss-20b.json` is a real one: commit `6cee5e81ee83917806bbde320786a8fb61efebee`, Apache-2.0, not gated, and Ollama digest `f38aa0c5…`, MXFP4.
- `--plan` prints the download, verify and upload commands, and runs none of them.
- `--verify` checks a downloaded copy against the manifest.

## Licenses (as read on 2026-12-13; not legal advice)

| Model | License | Gated | Keeping a private copy | Conditions |
|---|---|---|---|---|
| gpt-oss-20b / 120b (OpenAI) | Apache-2.0 | no | allowed | keep the license and notices; the repo also has a USAGE_POLICY file |
| Qwen3-14B (Alibaba) | Apache-2.0 | no | allowed | keep the license and notices |
| Phi-4-reasoning (Microsoft) | MIT | no | allowed | keep the copyright and permission notice |
| DeepSeek-R1 | MIT | no | allowed | keep the notice; distilled models follow their base model's license |
| Llama 3.3 (Meta) | Llama 3.3 Community License | yes | internal copies aren't addressed; distribution needs the license, a NOTICE file and "Built with Llama" | Acceptable Use Policy; over 700M monthly users needs a separate license; delete on termination |
| Gemma 3 (Google) | Gemma Terms of Use | yes | not verified (the terms page redirected) | read the terms before archiving |
| Magistral (Mistral) | not verified | not verified | not verified | find the exact repository first |

Apache-2.0 and MIT models are the safe core of an archive. Llama and Gemma need their terms read and accepted by the owner first.

## Sizes

| Model | Weights at the pinned commit | Whole repo |
|---|---|---|
| gpt-oss-20b | 13.8 GB, plus the 13.8 GB Ollama GGUF | 41.3 GB (duplicate `metal/` and `original/` copies; the plan skips them) |
| gpt-oss-120b | 65.2 GB | 195.9 GB (same duplicates) |
| Qwen3-14B (BF16) | 29.5 GB | 29.5 GB |
| Phi-4-reasoning (BF16) | 29.3 GB | 29.3 GB |

## Where to keep it, and the cost

| Storage | Price (read 2026-12-13) | About 150 GB* |
|---|---|---|
| Cloudflare R2 Standard (same account as the site) | $0.015 per GB-month for existing pay-as-you-go accounts until 2027-03-15; $0.0185 for subscriptions from 2027-01-01. 10 GB free. No egress fees. | about $2.30-2.80 a month |
| R2 Infrequent Access | $0.01 per GB-month, $0.01 per GB to read back, 30-day minimum | about $1.50 a month, plus about $0.28 to restore gpt-oss-20b |
| Backblaze B2 | $6.95 per TB-month; egress free up to 3x what's stored | about $1.05 a month |

\* gpt-oss-20b (safetensors and GGUF), gpt-oss-120b, Qwen3-14B and Phi-4-reasoning: about 152 GB. These are estimates from the list prices and sizes above. S3 prices weren't readable on the day and aren't quoted.

R2 limits that matter: one object can be up to about 5 TiB, and one upload part up to about 5 GiB. gpt-oss shards are 4.8 GB, so they upload in one part. The plan uses multipart above 4 GB anyway.

**Recommendation:** R2 Standard, in a private bucket on the site owner's Cloudflare account. It's the same account as the site, nothing is charged to restore, and it's about $3 a month for the core set. Turn on object versioning, and keep each manifest next to its files. Re-run `--verify` after every restore.

## Steps, after approval

1. The owner approves the storage and the list of models.
2. For each model:
   1. Write the manifest.
   2. Download the pinned commit.
   3. `--verify`.
   4. Upload with the printed commands.
   5. Upload the manifest.
3. Commit the manifests to `docs/archive/`. They contain no secrets.
4. Each quarter, restore one model into a test machine and run its test prompts.
