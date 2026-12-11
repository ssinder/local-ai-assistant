<div align="center">

# Local AI Assistant

**Process your resume, papers and contracts on your own machine — not a single byte leaves it.**

A fully **offline** desktop AI assistant. Small models running locally, doing the document work you never want to upload.
No account. No cloud. No API key. **No telemetry.**

[中文](./README.md) · [Docs](https://ssinder.github.io/local-ai-assistant/) · [Install](#quick-start) · [Scenarios](#what-it-does) · [Why it's different](#why-its-different) · [Contribute](#contribute)

[![CI](https://github.com/ssinder/local-ai-assistant/actions/workflows/ci.yml/badge.svg)](https://github.com/ssinder/local-ai-assistant/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ssinder/local-ai-assistant?label=Release&color=blue)](https://github.com/ssinder/local-ai-assistant/releases)
[![Docs](https://img.shields.io/badge/docs-online-green)](https://ssinder.github.io/local-ai-assistant/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/platform-macOS%20arm64%20%7C%20Windows-lightgrey.svg)](#platform-support)
[![Offline](https://img.shields.io/badge/network-100%25%20local-green.svg)](#privacy--offline)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6-blue.svg)](./app/src)
[![Tauri](https://img.shields.io/badge/Tauri-2-24c8db.svg)](./app/src-tauri)

</div>

---

## In one line

A **fully offline** desktop AI assistant that runs small models on your own hardware to handle the most
private document work you have. No account, no cloud, no API key, and **zero bytes uploaded**.

- 🖥️ **Runs on an 8GB integrated-graphics laptop** — 2B model ≈ 1.28GB, measured 113 tok/s
- 🔒 **Privacy as code invariants, not a slogan** — non-loopback endpoints rejected, network tools fail to load, local requests explicitly bypass system proxies
- 🧩 **A new scenario = one YAML file** — declarative manifests, no core-code changes, no release needed
- 🧪 **107-segment test chain, 3,200+ assertions, 278 Rust unit tests** — every guardrail is proven by constructing the input it should reject

> ★★ **The one thing that makes this different from every other local AI tool**: ★★
> **The model doesn't control the flow — the flow controls the model.**
>
> The flow is fully determined at **compile time** (declared in the scenario's manifest);
> the model only fills in the content of its own step.
> → **The same input must produce byte-identical output every run** — and that promise is
> **machine-verifiable** ([eval harness](docs/eval/README.md)).
>
> Why? The data makes it obvious: multi-turn tool-call reliability is **unpredictable**
> (at the same 8B size, multi-turn scores range from 3.9% to 70.0%)
> → **You cannot predict it by picking a bigger model** — and our users are people who
> don't know which model to pick.
> 📖 [Full rationale, including counter-evidence](docs/architecture.md)

---

## 🎬 30 seconds

![Demo GIF: detect & configure → pick a scenario → say what you need → get results](./screenshots/demo.gif)

> The demo walks the **product's real rendering path** (same code, same scenario declarations).
> Layout, interactions and copy are real; the "mock data" banner is real too — **we never pass fake data off as model output**.

<details>
<summary>Full interface</summary>

![Main interface](./docs/screenshots/preview.png)

</details>

---

## What it does

10 real scenarios covering the document work you actually need to keep on your machine.

| Scenario | Input | Output |
|---|---|---|
| **Rewrite resume** | `.txt` `.md` `.docx` `.pdf` + target role | Structured rewrite + step-by-step progress |
| **Polish paper** | `.txt` `.md` `.docx` `.pdf` | Polished draft + **per-paragraph change report** + **Word file with formatting preserved** |
| **Review contract** | `.txt` `.md` `.docx` `.pdf` | Risks / severity / source quote / negotiation advice (inline preview) |
| **Translate** | `.txt` `.md` `.docx` `.pdf` + target language | Per-paragraph translation + **side-by-side source table** |
| **Analyze table** | `.csv` | **Exact statistics** (computed by code, not guessed by the model) |
| **Summarize** | txt/md/Word/PDF | Chunked read, then **hierarchically merged** into one coherent summary |
| **Meeting notes** | transcript | Topics / **action items (who · what · when)** / open questions |
| **Polish email** | typed right in the box | Expression only — salutation and signature stay untouched |
| **Book invoices** | **multiple** CSV/txt/Word/PDF | Exact amount per invoice + categorized summary table |
| **Explain code** | `.py` `.js` `.ts` `.go` `.java` … | Function-by-function explanation + key takeaways |

### ★ The three details that actually matter

**1. Numbers are computed, not hallucinated**

Invoice amounts, table sums, averages and extremes are all produced by **deterministic code**.
Unrecognizable invoices are listed separately for you to check — they are **never silently recorded as 0**
(that would make the summary look right while quietly dropping a bill).
Contract payment terms, penalty ratios and non-compete periods work the same way: **rule hits cannot be
rewritten by the model**.

> This is not a nice-to-have. It is **the source of trust**: the same contract must yield the same verdict twice.

**2. The Word write-back keeps every bit of formatting**

When you feed the paper scenario a `.docx`, it also produces a write-back file: only the body paragraph
text is replaced — styles, numbering, headers, footers, images and reference fields are **all preserved**.
No copy-pasting the polished draft back into Word.

**3. When it isn't sure, it doesn't guess**

The input box understands "rewrite my resume" or "explain this function" and routes you to the right feature.
When it isn't confident it **lists the closest matches for you to pick** instead of picking one arbitrarily.

You can also keep talking afterwards — *"revise the second paragraph"* re-runs **only that paragraph** and
leaves everything else untouched.

### Boundaries, stated up front (design choices, not limitations)

- ❌ **Nothing** is uploaded: no document content, no file paths, no model output
- ❌ No promise to run 70B on an 8GB machine — only tiers your hardware can actually sustain
- ❌ PDFs must be text-selectable — scans and vector-exported PDFs have no text layer; you get an **explicit
  message**, never an empty result

---

## Why it's different

Most "local AI" projects just swapped the API for localhost. Here's what makes this one different:

### ★ Architecture: the model does not control the flow — the flow controls the model

```
   your input
      ↓
┌──────────────┐
│  Intent router│  lists options instead of guessing
└──────┬───────┘
       ↓
┌──────────────┐
│   Scenario    │  ← ★ declarative manifest
│   manifest    │     the whole flow is fixed at compile time
└──────┬───────┘
       ↓
┌──────────────┐
│ 7 guardrails  │  budget→device→preflight→step→schema→sanity→consistency
└──────┬───────┘
       ↓
   output + auditable run evidence
```

**The key constraint**: the model only fills a structured field at a **restricted node**. It **never decides
what happens next**.

> **Why?** Not because small models are "too weak" — but because **multi-turn tool-call reliability is
> unpredictable**.
>
> BFCL V4 (official leaderboard, updated 2026-04-12):
>
> | Model | Size | Single-turn AST | **Multi-turn** |
> |---|---|---|---|
> | Qwen3-1.7B | 1.7B | 82.9% | **11.0%** |
> | Qwen3-4B | 4B | 87.9% | **22.1%** |
> | Qwen3-8B | 8B | 87.6% | **41.8%** |
> | Qwen3-14B | 14B | 84.9% | **34.8%** ← *lower than 8B* |
> | Llama-3.1-8B | 8B | 84.0% | **11.1%** |
> | Llama-3.3-70B | 70B | 88.0% | **21.5%** ← *lower than many small models* |
> | xLAM-2-8b | 8B | 84.6% | **70.0%** ← *higher than 235B* |
>
> Single-turn accuracy rises only **7pp** from 1.7B to 235B, while multi-turn accuracy swings from
> 3.9% to 70.0% at the *same* 8B size — driven by **training objective, not parameter count**.
> → **You cannot predict multi-turn reliability by picking a bigger model.**
> → And our users are people who don't know which model to pick.
> → A system that "usually works but occasionally fails completely" is a disaster for them.
>
> **→ That's the real reason for fixed flows: not that the model is weak, but that its strength is
> unpredictable.**
>
> 📖 [Full rationale, including counter-evidence and costs](docs/architecture.md) ·
> [Eval harness: N runs must be byte-identical](docs/eval/README.md)

### ★ Reliability: every guardrail has evidence it actually blocks

| Mechanism | How it works |
|---|---|
| **Single source of truth** | One semantic, one place (HTML escaping, byte formatting, error-code allowlists — all converged) |
| **Declared ≠ active** | To check whether a constraint works, ask "does grepping it hit **executable code**?" |
| **Reverse verification** | Every new guardrail ships with a negative case — construct the input it should reject, confirm it rejects |
| **Decisive experiments** | The same input must yield different results under two configs, and the difference must be explainable **only** by that mechanism |
| **Tests walk the product path** | Otherwise you verify "the tool works" while the product verifies "the wiring works" — one green, one broken |

### ★ Privacy: three code invariants, not documentation

1. **Endpoint** — `LLMClient` refuses non-loopback addresses at construction time
2. **Tools** — a scenario declaring `local-only` that ships a network tool **fails to load**
3. **Proxy** — local requests call `.no_proxy()` explicitly, so a system proxy can't forward your resume
   to a proxy server

**Telemetry: zero records.** Usage stats persist numeric metrics only — **not even file paths** (a path
leaks identity on its own).

Verify it yourself:

```bash
tail -3 ~/Library/Application\ Support/com.localai.assistant/usage/records.jsonl
```

You should see only `scenarioId` / `tokens` / `latencyMs`. See [`docs/testing-guide.md`](./docs/testing-guide.md) §6.

---

## Quick start

### Option A: desktop app (recommended)

1. Download the installer for your platform (table below)
2. Launch → click **"Detect my computer and auto-configure"**
3. Pick a folder for models → click **"Download the recommended model"** (≈1.28GB, SHA-256 verified, resumable)
4. Click "Start" → pick a scenario, fill in the inputs

> Model download is **the only networked step**, and it is labeled as such in the offline-boundary table.
> Weights come from HuggingFace; **no document content is uploaded**.

### Option B: from source

```bash
# 1. Runtime binaries (~40MB, auto-detected per platform)
python3 scripts/setup_sidecar_binaries.py

# 2. Model (1.28GB, SHA-256 verified)
python3 scripts/fetch_model.py Qwen/Qwen3.5-2B-GGUF qwen3.5-2b-q4km.gguf ./models/

# 3. Launch
cd app && npm install && npm run tauri dev
```

Full walkthrough and acceptance checklist: [`docs/testing-guide.md`](./docs/testing-guide.md).

### Minimum hardware

| Tier | RAM | Model | Disk | Experience |
|---|---|---|---|---|
| Minimal | 4 GB | Qwen3.5-0.8B Q4_K_M | ~532 MB | Usable, slow |
| **Recommended** | **8 GB** | **Qwen3.5-2B Q4_K_M** | **~1.28 GB** | **Smooth** |
| Comfortable | 16 GB+ | Qwen3.5-4B Q4_K_M | ~2.74 GB | More accurate |

- **Speed methodology**: measured on the author's machine (Apple Silicon M4 Pro / 24GB / Metal GPU) —
  0.8B ≈ 180 tok/s, 2B ≈ **113 tok/s**, 4B ≈ 56 tok/s, first-token latency ≈ 24ms.
  → The 17–27 tok/s figure for 2B on an 8GB **Windows** iGPU laptop is an **extrapolation**, not a measurement.
  The UI shows tier names and ranges only.
- Download size ≠ runtime memory: the 4B model is 2.74GB on disk, ~3.5GB resident.
- Full methodology: [`docs/benchmarks-summary.md`](./docs/benchmarks-summary.md) §3.

---

## Platform support

| Platform | Status |
|---|---|
| macOS arm64 (Apple Silicon) | ✅ **Verified on real hardware** |
| macOS Intel | ⚠️ Build queue is tight — may be missing from some releases |
| Windows x64 / iGPU | ⚠️ Binaries ready, **real-hardware validation in progress** — [claim a machine and help us verify](#contribute) |
| Linux | ⚠️ Not verified |

**Windows is the biggest gap, and the place community help matters most.**
The project's core claim — "an 8GB integrated-graphics laptop can run this" — currently rests on
**formula-based extrapolation**, not measurement. And 65–80% of PCs in China use integrated graphics only.

**Have a Windows machine? You can help in ~20 minutes, no programming required:**

```bash
git clone <repo-url> && cd <repo-dir>
python scripts\diagnose.py          # diagnose your environment
```

Full steps: [`docs/windows-acceptance.md`](./docs/windows-acceptance.md).
A ready-made issue template is included — just pick **"🪟 Windows 验收"** when opening one.

**Reporting a failure counts as a successful contribution** — especially for *declared-vs-actual* mismatches
like "the UI says Vulkan but it actually runs on CPU".

---

## How much test code does a new scenario cost?

**One file.** The scenario package declares what it expects; a generic contract suite validates every
package automatically:

```yaml
# app/scenarios/<scenario-id>/contract.yaml
expect:
  steps: 5
  outputs:
    - name: explanation
      kind: text
      preview: true
      file: true
  usesForeach: true
```

The suite checks: loads successfully, **declaration ↔ steps ↔ outputs all line up**, no "declared but nobody
produces it" dead declarations, every input has a UI entry, every step has a human label, no jargon in UI
copy, and **exclusion constraints are not tautologies**.

→ Adding a scenario drops from "400 lines of copy-paste" to "30 lines of declaration".
See [`docs/scenario-authoring.md`](./docs/scenario-authoring.md) §8.

---

## Development

```bash
cd app
npm test              # full frontend test chain (107 segments)
npm run typecheck     # real type checking (tsc --noEmit)

cd src-tauri
export PATH="$HOME/.cargo/bin:$PATH"
cargo test --lib      # full Rust unit tests
```

**Testing discipline: tests passing ≠ build passing ≠ product running.** Verify all three separately.

Live e2e requires the engine running (**always with `--reasoning off`**), see
[`docs/testing-guide.md`](./docs/testing-guide.md) §2.3.

---

## Documentation

| Doc | Contents |
|---|---|
| [`docs/ONBOARDING.md`](./docs/ONBOARDING.md) | **★ 10-minute onboarding** — setup / run / tests / directory map / common traps |
| [`docs/good-first-issues.md`](./docs/good-first-issues.md) | **★ Find something to work on** — every task has acceptance criteria |
| [`registry/README.md`](./registry/README.md) | **Third-party scenario package index** — how to submit one (still empty) |
| [`docs/windows-acceptance.md`](./docs/windows-acceptance.md) | **Windows acceptance checklist** — 20 minutes to fill our biggest gap |
| [`docs/development-plan.md`](./docs/development-plan.md) | Design decisions and measurements (49 rounds of first-hand records) |
| [`docs/testing-guide.md`](./docs/testing-guide.md) | How to use it as a user / how to run tests / **how to verify the UI visually** / troubleshooting |
| [`docs/benchmarks-summary.md`](./docs/benchmarks-summary.md) | Reliability & performance one-pager (measured / extrapolated / unverified kept apart) |
| [`docs/scenario-authoring.md`](./docs/scenario-authoring.md) | How to add a scenario package (including boundary-path rules) |
| [`docs/benchmarks.md`](./docs/benchmarks.md) | Model matrix, field accuracy, speed measurements (full first-hand records) |
| [`docs/mcp-evaluation.md`](./docs/mcp-evaluation.md) | MCP integration decision record (what to take, what not to) |
| [`research/`](./research/) | Architecture, model selection and competitive research |
| [`CONTRIBUTING.md`](./CONTRIBUTING.md) | How to contribute |
| [`CHANGELOG.md`](./CHANGELOG.md) | Changelog |

---

## Contribute

The rule of this project: **prove it actually runs before arguing about what it should look like.**

- 🐛 **Report bugs** — especially Windows behavior, that's our scarcest data
- 🎨 **Improve the UI** — "the copy is confusing" or "the layout broke" turns no assertion red; it needs human eyes
- 📦 **Add a scenario package** — one YAML + one schema, validated by the contract suite
- 🧩 **Install third-party features** — "Switch feature → See what's installable" in the app; the index is still empty, [submit the first one](./registry/README.md)
- 📖 **Translate** — the UI is currently Chinese; the English pass is underway

★ First time here? Start with [10-minute onboarding](./docs/ONBOARDING.md), then pick one from [good first issues](./docs/good-first-issues.md).

See [`CONTRIBUTING.md`](./CONTRIBUTING.md).

---

## License

Project code: [**MIT**](./LICENSE). Third-party components (llama.cpp MIT, Qwen models Apache-2.0, …) carry
their own licenses — see [`NOTICE`](./NOTICE).

> Note: the project's MIT license does not affect downloaded model licenses — Qwen3.5 remains Apache-2.0.

---

<div align="center">

**If this saved you time, a star is the biggest encouragement an author can get.**

⭐ Also consider recommending it to anyone handling sensitive documents — that's exactly why it exists.

</div>
