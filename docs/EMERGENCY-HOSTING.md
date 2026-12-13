# Emergency self-hosting on rented GPUs (strategy)

**Status:** a plan only. Nothing is provisioned. Renting a GPU or buying storage needs the site owner's approval each time.

## When to use it

Second opinions normally come from the host's computer or a cloud provider through the router ([PROVIDERS.md](PROVIDERS.md)). This plan is for when that isn't enough:
- the model we rely on is withdrawn from every provider;
- providers change it in a way that breaks our measurements;
- we need a pinned version for a benchmark.

## Tiers

| Tier | What | Cost | Ready in |
|---|---|---|---|
| 0 | The host's own computer (Ollama) | free | now |
| 1 | Another cloud provider, through the router's failover | per token | now |
| 2 | **Our own server on a rented GPU**, restored from the archive ([MODEL-ARCHIVE.md](MODEL-ARCHIVE.md)) | per second of GPU | measure it in the first drill |

## Which GPU

| Model | Memory needed (from OpenAI and vLLM docs) | GPU |
|---|---|---|
| gpt-oss-20b | about 16 GB | one A100 80GB (documented for vLLM). L4 or L40S with llama.cpp or Ollama: vLLM doesn't yet document support for those GPUs, so test first |
| gpt-oss-120b | one 80 GB GPU (MXFP4) | one A100 80GB or H100 80GB |
| a 14B model in BF16 (Qwen3-14B, Phi-4-reasoning) | about 30 GB of weights | one A100 80GB, or a 48 GB card such as the L40S |

## Prices (on-demand, per GPU-hour, read 2026-12-13)

| Provider | L4 | L40S | A100 80GB | H100 80GB | Billing |
|---|---|---|---|---|---|
| RunPod Community | $0.44 | $0.79 | $1.19 (PCIe) / $1.39 (SXM) | $1.99 (PCIe) / $2.69 (SXM) | per second |
| RunPod Secure | $0.69 | $1.09 | $2.09 / $2.19 | $2.89 / $4.39 | per second |
| Modal | $0.74 | $1.99 | $2.69 | $4.29 | per second |
| Lambda | — | — | $3.19 (8x) | $4.59-4.89 | not stated |

AWS, Google Cloud and Vast.ai prices weren't readable on the day and aren't quoted. Storage near the GPU:
- RunPod network volumes: $0.07 per GB-month, Secure Cloud only. They survive the pod.
- Modal Volumes: $0.09 per GiB-month.

Keep the long-term copy in R2 and restore when needed. A volume costs money every month even when unused.

**Default pick:** a RunPod Secure A100 80GB at about $2.19 an hour. It runs either gpt-oss model, is billed per second, and supports network volumes. Modal, also billed per second, is the second choice.

## Runbook

1. **Approval.** The owner approves the GPU, the hours, and a budget.
2. **Start a GPU machine** with a 100-200 GB disk or volume.
3. **Restore the weights** from the archive (R2), then check them:
   ```bash
   node tools/archive-manifest.mjs --verify docs/archive/openai__gpt-oss-20b.json ./openai__gpt-oss-20b
   ```
4. **Serve with an API key**, on the exact files that were checked:
   ```bash
   vllm serve ./openai__gpt-oss-20b --served-model-name gpt-oss-20b --api-key "$CUSTOM_API_KEY"
   ```
   The docker equivalent is `vllm/vllm-openai`. For gpt-oss-120b on an 80 GB H100, the vLLM recipe adds `--gpu-memory-utilization 0.95 --max-num-batched-tokens 1024`.
5. **Expose it** over HTTPS (the provider's proxy URL), never without the key.
6. **Check it**, spending nothing:
   ```bash
   CUSTOM_API_KEY=... node tools/run-open-model.mjs --route custom:gpt-oss-20b --base https://<host>/v1 --check
   ```
   Then run the model's test prompts in strict mode and compare with the archive's expected answers.
7. **Use it:** add `--route custom:gpt-oss-20b --base https://<host>/v1` to the terminal tool. The browser can't reach a custom host unless its origin is added to the site's `connect-src`.
8. **Shut it down** when done. Billing is per second, so an idle machine costs money.

## Drill

Once a quarter, with approval, run the runbook end to end for gpt-oss-20b. It should cost a few dollars: well under an hour on an A100 at about $2.19 an hour. Record:
- the time from start to first answer (this is the "ready in" figure above);
- the cost;
- whether the test prompts still match.
