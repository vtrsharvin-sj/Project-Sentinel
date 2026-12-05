# LLM API probe

Script: `scripts/probe_llm.py` (run with `backend/.venv/Scripts/python scripts/probe_llm.py [model ...]`). It reads `NEXUS_API_KEY` and `NEXUS_API_URL` from `.env`, never prints the key, lists `GET /v1/models`, then sends a short JSON-output chat completion to each requested model (with `response_format=json_object`, then prompt-only) and reports status and latency.

## Provider

- The original Nexus API (`https://apidev.navigatelabsai.com`) was unreachable (HTTP 522). The old values are kept in `.env` as commented `NEXUS_LEGACY_*` lines.
- The project now uses **NVIDIA NIM** (`https://integrate.api.nvidia.com`), an OpenAI-compatible endpoint. The variable names `NEXUS_API_KEY`, `NEXUS_API_URL` and `NEXUS_MODEL` are kept and treat any OpenAI-compatible endpoint as the LLM.
- **NVIDIA NIM must be listed in the third-party disclosure.**

## Results (probe run)

- Path prefix: `/v1`. `NEXUS_API_URL` is set without `/v1`; the probe accepts it with or without. The LLM client must do the same (strip a trailing `/v1`, then call `/v1/models` and `/v1/chat/completions`).
- Auth: `Authorization: Bearer <key>`.
- `GET /v1/models`: 200 in about 0.3 s, 31 models. They include chat/LLM models, embedding, safety-guard, PII, video and code models. Listed does not mean callable: three of the listed models returned 404 for this account.
- Chat models that answered:

| Model | JSON-mode result | Latency (short JSON) |
|---|---|---|
| Small instruction-tuned model (chosen) | valid JSON, both modes | 0.3 to 0.5 s (1.5 to 3 s for a realistic incident prompt) |
| Second small hosted model (fallback) | valid JSON, both modes | 2.8 to 5.5 s (3.6 to 12.4 s realistic) |
| Very large reasoning model | truncated or invalid JSON at 300 tokens (reasoning model) | about 8.5 s |
| Mid-size model (30B class) | empty content | about 0.9 s |
| Very large model (1T class) | empty content | 8 to 11 s |
| Fast hosted model from another vendor | read timeout (60 s) | n/a |

Empty or truncated content on the larger models is consistent with reasoning output consuming the token budget. One further 70B-class model that was requested is not in this catalogue.

## Chosen model

A small hosted instruction-tuned LLM (set through `NEXUS_MODEL`, or auto-discovered when empty). It is the fastest, returns valid JSON with and without `response_format={"type":"json_object"}`, and stays well under 10 s. The second small hosted model is the fallback. Exact model names are kept out of the product and the docs; the model id is stored internally with each report and audit entry.

Recommendations for the client: use `temperature=0`, send `response_format=json_object` and also instruct JSON in the prompt, validate the parsed JSON, fall back to rule-based mode on error, timeout or invalid JSON, and use a 10 s request timeout.

## Rate limits

No `x-ratelimit-*` headers were returned and no 429 occurred during about 20 requests. NIM's hosted trial tier is rate limited (commonly cited as about 40 requests per minute, not verified here), so the client should cache or throttle calls and handle 429 with backoff.
