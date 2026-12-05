# LLM API probe

Script: `scripts/probe_llm.py` (run with `backend/.venv/Scripts/python scripts/probe_llm.py [model ...]`). It reads `NEXUS_API_KEY` and `NEXUS_API_URL` from `.env`, never prints the key, lists `GET /v1/models`, then sends a short JSON-output chat completion to each requested model (with `response_format=json_object`, then prompt-only) and reports status and latency.

## Provider

- The original Nexus API (`https://apidev.navigatelabsai.com`) was unreachable (HTTP 522). The old values are kept in `.env` as commented `NEXUS_LEGACY_*` lines.
- The project now uses **NVIDIA NIM** (`https://integrate.api.nvidia.com`), an OpenAI-compatible endpoint. The variable names `NEXUS_API_KEY`, `NEXUS_API_URL` and `NEXUS_MODEL` are kept and treat any OpenAI-compatible endpoint as the LLM.
- **NVIDIA NIM must be listed in the third-party disclosure.**

## Results (probe run)

- Path prefix: `/v1`. `NEXUS_API_URL` is set without `/v1`; the probe accepts it with or without. The LLM client must do the same (strip a trailing `/v1`, then call `/v1/models` and `/v1/chat/completions`).
- Auth: `Authorization: Bearer <key>`.
- `GET /v1/models`: 200 in about 0.3 s, 31 models. They include chat/LLM models, embedding, safety-guard, PII, video and code models. Listed does not mean callable: `google/gemma-3-12b-it`, `google/gemma-3-4b-it` and `bigcode/starcoder2-15b` returned 404 for this account.
- Chat models that answered:

| Model | JSON-mode result | Latency (short JSON) |
|---|---|---|
| `nvidia/nemotron-3.5-bolt-e4b` | valid JSON, both modes | 0.3 to 0.5 s (1.5 to 3 s for a realistic incident prompt) |
| `minimaxai/minimax-m3.1-flash` | valid JSON, both modes | 2.8 to 5.5 s (3.6 to 12.4 s realistic) |
| `nvidia/nemotron-3-ultra-550b-a55b` | truncated or invalid JSON at 300 tokens (reasoning model) | about 8.5 s |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | empty content | about 0.9 s |
| `mistralai/mistral-large-4-1t-a52b` | empty content | 8 to 11 s |
| `z-ai/glm-5.3-flash` | read timeout (60 s) | n/a |

Empty or truncated content on the larger models is consistent with reasoning output consuming the token budget. `meta/llama-3.3-70b-instruct` is not in this catalogue.

## Chosen model

`NEXUS_MODEL=nvidia/nemotron-3.5-bolt-e4b`. It is the fastest, returns valid JSON with and without `response_format={"type":"json_object"}`, and stays well under 10 s. Fallback: `minimaxai/minimax-m3.1-flash`.

Recommendations for the client: use `temperature=0`, send `response_format=json_object` and also instruct JSON in the prompt, validate the parsed JSON, fall back to rule-based mode on error, timeout or invalid JSON, and use a 10 s request timeout.

## Rate limits

No `x-ratelimit-*` headers were returned and no 429 occurred during about 20 requests. NIM's hosted trial tier is rate limited (commonly cited as about 40 requests per minute, not verified here), so the client should cache or throttle calls and handle 429 with backoff.
