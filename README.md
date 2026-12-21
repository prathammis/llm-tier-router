# LLM Tier Router

A self-hosted, OpenAI-compatible proxy that pools free LLM tiers and fails over
automatically, so prototypes keep running when a free tier says *no*.

Point one URL at it, ask for a model by **role** instead of by name — `small-fast`,
`large-reasoning` — and it spends whichever provider's free quota is actually
available. No paid keys, no reconfiguring your app when a provider changes.

```bash
curl -s localhost:8787/v1/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"small-fast","messages":[{"role":"user","content":"hi"}]}'
```

The `x-openllmrouter-provider` response header tells you who answered, and
`x-openllmrouter-attempts` tells you how many it took to get there.

---

## Why this exists

You build a prototype on free LLM tiers. It works for a morning, then Groq starts
429ing. You go read a provider's docs, discover your quota is per-model *and*
per-day, add a second key, wire a fallback, and now half your afternoon is a
router instead of the thing you were building.

So you find a curated list of free providers. It has 89 of them. Six weeks later
three of its model IDs are dead.

**That last part is not a hypothetical.** While seeding this project's own
`limits.yaml` against live provider APIs, all three OpenRouter model IDs written
from research turned out to be gone — `meta-llama/llama-3.3-70b-instruct:free`,
`deepseek/deepseek-v3.2-0324:free` and `meta-llama/llama-3.2-3b-instruct:free` are
no longer in the free lineup. The current one is Gemma 4, Nemotron 3.5 and GLM 5.3.
The registry in this repo is wrong in exactly the way the ones you copy from are
wrong, which is why it is a pull-request-able YAML file rather than hardcoded
defaults.

## What it does

| | |
|---|---|
| **OpenAI-compatible** | `POST /v1/chat/completions`, streaming included. Clients change one base URL. |
| **Per-key quota tracking** | Requests/min, requests/day, tokens/min, tokens/day in SQLite. Per *key*, because that is what providers enforce. |
| **Rate-limit headers** | Reads Groq/Google (`-remaining-requests` = daily, `-remaining-tokens` = per-minute) and OpenRouter's flat dialect, plus `Retry-After`. |
| **Automatic failover** | On 429, 401, 5xx, timeout or a locally-exhausted budget. Breadth-first: the best model of every provider before any provider's second. |
| **Model equivalence groups** | `small-fast`, `large-reasoning`, `long-context`, `vision` — plus `provider/model` for when you want a specific one. |
| **Community limits registry** | `limits.yaml`. Every number cites a provider doc and carries a `confidence` field. Stale number → PR. |
| **Status page** | `GET /` renders remaining quota per provider; `GET /status` is the same as JSON. |

## Quick start

```bash
git clone https://github.com/prathammis/openllmrouter
cd openllmrouter
npm install
cp .env.example .env          # add the keys you have; the rest are skipped
npm start                     # http://localhost:8787
```

The proxy boots with any subset of keys and simply skips the providers you have
not configured. With no keys at all it still serves `/v1/models` and the status
page, so you can see what to fill in.

### See failover happen, with no keys and no network

```bash
npm run demo:mock
```

This runs the same `Router` the server uses against a mock upstream that behaves
like a bad day: one provider 429s with `Retry-After`, one 500s in a loop, one key
is revoked. Sample of what it prints:

```
  SCENARIO 2: the best provider returns 429; the request still succeeds
    answered by groq/gpt-oss-20b (key #0) in 6ms
    chain:  google#0[rate_limited 429] -> groq#0[ok 200]

  SCENARIO 3: that provider is now cooling down; later requests skip it entirely
    answered by groq/gpt-oss-20b (key #1) in 3ms
    chain:  google#0[local_budget] -> groq#1[ok 200]

  SCENARIO 4: one revoked key does not write off a provider
    answered by groq/gpt-oss-20b (key #1) in 3ms
    chain:  groq#0[auth_failed 401] -> groq#1[ok 200]
```

Note `local_budget` in scenario 3: the proxy *refused to send* to a provider it
already knew was cooling down. It did not burn a request and 200ms of latency
discovering what it had already been told.

### The same thing against real providers

```bash
# .env needs at least GEMINI_API_KEY or GROQ_API_KEY
npm run demo:live              # 6 requests through the "small-fast" group
npm run demo:live large-reasoning 20
```

## Using it from a real app

Any OpenAI SDK works. Change the base URL, keep the model name generic:

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://localhost:8787/v1", apiKey: "unused" });

const r = await client.chat.completions.create({
  model: "small-fast",                       // a group, not a provider
  messages: [{ role: "user", content: "hi" }],
});
```

Available model names (`GET /v1/models` lists all of them):

- **group aliases** — `small-fast`, `large-reasoning`, `long-context`, `vision`
- **`provider/model`** — `groq/llama-3.3-70b-versatile`, `google/gemini-decision-2`,
  `openrouter/z-ai/glm-5.3:free`, `cerebras/llama-3.1b`, `github/openai/gpt-4o`
- **bare model id** — allowed when no two providers share it

Pin one provider when you need to: `?provider=groq` or the
`x-openllmrouter-provider: groq` header.

### Multiple keys = multiple times the quota

Providers cap free tiers **per key**. Add `_2`, `_3` to any provider's env var and
the router round-robins them, tracking quota separately for each:

```dotenv
GROQ_API_KEY=gsk_one
GROQ_API_KEY_2=gsk_two
GROQ_API_KEY_3=gsk_three
```

A revoked key is benched on its own; the provider stays in play.

## Endpoints

| | |
|---|---|
| `POST /v1/chat/completions` | the product. Honours `stream: true`. |
| `GET /v1/models` | every provider/model pair plus every group alias. |
| `GET /` | status page: quota per provider, group table. |
| `GET /status` | the same, as JSON. |
| `GET /attempts?limit=50` | the failover log — this is the interesting one. |
| `POST /admin/reset` | wipe counters (useful after a bad-day test run). |
| `GET /health` | liveness. |

## The limits registry

`limits.yaml` is the part of this project worth contributing to.

```yaml
- id: groq
  display: Groq
  base_url: https://api.groq.com/openai/v1
  style: openai
  api_key_env: GROQ_API_KEY
  docs: https://console.groq.com/docs/rate-limits
  status: active
  default_limits:        # account-wide caps inherited by models with none
    rpm: 8
    tpm: 6000
  header_limits:         # which header carries which window
    requests: x-ratelimit-remaining-requests   # daily
    tokens: x-ratelimit-remaining-tokens       # per-minute
  models:
    - id: llama-3.3-70b-versatile
      groups: [large-reasoning, long-context]
      scope: account     # quota shared across this provider's models
      priority: 92
      confidence: medium
```

`confidence` is `high` when the provider documents the exact number, `medium` when
it is documented but depends on your account's tier, and `low` when it is a guard
value. `status: no-longer-free` means the router **skips that provider entirely**
unless you set `ALLOW_UNVERIFIED_PROVIDERS=true` — Mistral is in the registry with
that status because its API is no longer on the free plan.

**An unknown cap is better than a fake one.** Where a provider does not publish
a number (e.g. `google/gemini-2.5-flash-lite`), it is omitted rather than invented.
A fake cap makes the router refuse requests that would actually have succeeded;
an omitted cap lets the router send, read `Retry-After`, and cool down safely.

Check the file:

```bash
npm run validate:limits
```

```
limits.yaml is valid (version 1)
  updated:   2026-12-20
  providers: 6
  models:    18 (16 with a published limit)
  groups:    small-fast, large-reasoning, long-context, vision
  active          groq, google, openrouter, cerebras, github
  no-longer-free  mistral

models with no limit (provider 429s will drive failover here):
  - google/gemini-2.5-flash-lite
  - mistral/open-mistral-nemo

WARNING: groups with a single provider (no failover possible):
  - vision
```

That warning is **currently true, and it is a real gap in this registry.** Every
free vision model I could verify lives on OpenRouter, so a request for `vision`
has no second provider to fall back to. Two OpenRouter models is not failover —
they share one account cap and one point of failure. Fixing it means finding a
free vision model on Groq, Cerebras or GitHub Models and adding it here.

The check exists because a group with one provider is not a group, it is a single
point of failure with a nice name.

## Quota model, briefly

Two numbers are stored per (provider, key, model) and the distinction matters:

- **`local_*`** — what this proxy counted, in windows it owns.
- **`header_*`** — what the provider actually said on its last response.

The router trusts the header when it has one and falls back to its own count
otherwise, because providers reset windows whenever they like. Before sending, a
provider is skipped if *any* published limit for that key is already met.

Failure handling, deliberately boring:

| signal | what happens |
|---|---|
| 429 | cool **that key** for exactly `Retry-After`; else `COOLDOWN_SECONDS` |
| 401 / 403 | bench that key for `BENCH_SECONDS`, try the next key for the same model |
| 404 / model-not-found | treat as a registry problem, move on |
| 5xx, timeout, connection failure | cool down; after three in a row, bench for `BENCH_SECONDS` |
| every provider failed | **429** if the whole chain was rate limited (with `Retry-After` passed through), otherwise **503** |

That last row is a small design decision worth stating: if every provider was
genuinely rate limited, the proxy returns 429 and tells the client when to come
back. If providers were down, it returns 503. Telling a client "slow down" when
the truth is "upstream is broken" sends it into the wrong retry loop.

## Security default

The proxy **binds to 127.0.0.1** and refuses to start on any other interface
without `OPENLLMROUTER_KEY`:

```
refusing to bind 0.0.0.0 without a client key.

An open router is an open wallet: every request spends YOUR free quota,
and free tiers ban accounts, not strangers.
```

Generate a key with `npx tsx scripts/make-key.ts`. This matters more than a
warning in a startup log: an open free-tier proxy is a way for other people to
get your accounts rate-limited or banned. `docker-compose.yml` publishes the port
on `127.0.0.1` only for the same reason.

## Tests

```bash
npm test          # 94 tests, no network, no keys
npm run typecheck
```

Failover, breadth-first ordering, key rotation, cooldown/bench behaviour, rate
limit header parsing, both adapters (OpenAI and Google's native `generateContent`,
including response translation back to OpenAI shape), streaming pass-through, the
bind rule, and a real `node:http` server driven end to end.

## Stack

TypeScript on **Node 24** run with `tsx`. `node:sqlite` is built in since Node
22.5, so there is no native compile and no ORM — the whole quota book is one
18-column table. `js-yaml` is the only runtime dependency besides `tsx`. The
status page is a template string, not a frontend framework.

## Running in Docker

```bash
docker compose up -d      # 127.0.0.1:8787, quota survives restarts on a volume
```

## What's next

Deliberately not built yet — the MVP stops where the useful thing stops.

1. **Registry freshness automation.** A scheduled job that diffs `limits.yaml`
   against providers' public `/models` endpoints and opens the PR when a model ID
   dies. This project already proved it needs itself.
2. **Provider coverage.** The list that inspired this counts ~89 providers with
   free tiers. Nine are live in the OpenRouter lineup alone. Most speak OpenAI, so
   they are YAML entries rather than code.
3. **Measured-latency routing.** Today ordering is priority from the YAML. Actual
   observed latency per provider is already in the attempts table.
4. **Token counting that is not `chars/4`.** A real tokenizer, or better: trust
   the `usage` block from the response and pre-estimate only for the budget check.
5. **Anthropic + Responses API surfaces**, like freelm and tiller-router offer.
6. **Client-side budgets.** Per API key: "this prototype gets 200 requests a day
   across everything."
7. **SQLite → something concurrent**, if anyone runs this with real traffic.

## Prior art

- [freelm](https://github.com/shihabshahrier/freelm) — pools free tiers with
  failover, as a **library**. Hedging and latency-ranked routing, which this
  project does not do. It is the closest thing to this and worth reading.
- [tiller-router](https://github.com/dellarb/tiller-router) — self-hosted proxy
  with virtual model names and a web UI. Explicitly steerable rather than clever;
  much broader provider list. Its routing is configured order, not quota-aware.
- [awesome-free-ai-apis](https://github.com/RitOnchain/awesome-free-ai-apis) —
  the curated list (89 providers, 458 free models). This project's `limits.yaml`
  is that idea, machine-readable and validated in CI.
- [agx](https://github.com/xsser/agx) — stretches Gemini/Antigravity quota by
  hand. Useful evidence that quota juggling is real work people already do.

The gap those leave: freelm is a library you embed, tiller-router is a router you
configure. This is a **quota-aware proxy whose main artefact is a community data
file**, because the hard part was never the failover — it is knowing the limits.

## License

MIT
