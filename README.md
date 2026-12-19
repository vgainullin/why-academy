# Why Academy

Why Academy is a reader for papers and textbook chapters that asks *why*. Open a PDF on your phone, iPad or laptop, select the line you don't follow, and ask for an explanation. The answer stays pinned to that passage, you can keep asking follow-up questions, and anything worth keeping becomes a flashcard or a note. Everything syncs to a passkey account and works offline.

**Use it:** [why-reader.openrnd.dev](https://why-reader.openrnd.dev)

The rest of Why Academy (interactive derive-it-yourself lessons, a handwriting derivation playground and a quadratics game) is described [below](#more-in-why-academy).

---

## Using the reader

The screenshots are from an iPhone; on an iPad or laptop the same tools sit in a wider layout with a side pane. With an Apple Pencil the pen writes and fingers scroll and select; on a phone, with no Pencil, a finger draws when a drawing tool is on.

### 1. Sign in and add a paper

Open the reader and tap **Create account** (an email and a password, the same on every device). In Settings (⋯ menu), pick an AI backend: OpenRouter with your own API key, or your own endpoint (LM Studio, or Claude through the [bridge](#optional-claude-on-your-own-machine-as-the-ai-backend)). Then tap ☰ to open the library and **Add PDF**. The library also holds your notes, a search over papers, notes and highlights, and the **Study** entry.

<img src="docs/reader/library.png" width="260" alt="Library with Study, papers and notes">

### 2. Select a passage

Tap a word and drag the handles; they snap to whole words, and a selection can run across pages. The bar that pops up offers **Highlight**, **Explain**, **Comment** and **Card**, plus highlight colours. For an equation or figure, use the **Region** tool and drag a box around it.

<img src="docs/reader/selection.png" width="260" alt="A selected sentence with the Highlight, Explain, Comment and Card bar">

### 3. Ask why

**Explain** opens a sheet under the page with the passage quoted at the top. Type what you want explained ("why does it saturate?"), or send it empty to have the whole passage explained. The passage stays visible above the sheet and is marked on the page.

<img src="docs/reader/explain-draft.png" width="260" alt="Explain sheet with the quoted passage and a question box">

The explanation comes back as a one-sentence answer, the reasoning in plain terms, why it matters, and a check-yourself question, with equations typeset. Ask follow-up questions in the box at the bottom; the whole thread stays attached to the passage. Tap the mark's chip on the page later to reopen it.

<img src="docs/reader/thread.png" width="260" alt="An explanation thread with a follow-up box">

### 4. Keep what you learned

**Card** turns the selection into a flashcard. Edit the front and back, or tap **Draft with AI**; equations in a region are read into LaTeX. A card can carry handwritten ink.

<img src="docs/reader/card-dialog.png" width="260" alt="New card dialog with front, back and Draft with AI">

**Marks** lists every highlight, comment, todo and explanation in the paper, filtered by kind (for example "Not clear yet"), and the notes that link to it. **Contents** jumps to sections, pages and bookmarks.

<img src="docs/reader/marks.png" width="260" alt="Marks pane with a Not clear yet filter">

**Notebook** opens a notes page beside the PDF. Notes are Markdown text blocks plus ink blocks. Link to another paper or note with `[[Title]]` and to an exact passage with `[[@mark]]`; ink converts to LaTeX on demand, and SymPy checks each step of a handwritten derivation.

<img src="docs/reader/notebook.png" width="260" alt="Notebook under the PDF with text and ink blocks">

### 5. Study

**Study** (in the library) reviews the flashcards that are due, scheduled with FSRS, and lists the explanations you haven't finished reading. Mark one **I understand it now**, save it as a note, make a card from it, or have it explained again.

<img src="docs/reader/study.png" width="260" alt="Study view with due cards and explanations to read">

The ⋯ menu also has a dark theme (it follows the system until you choose), Settings and sign-out.

---

## More in Why Academy

Why Academy began as a free, open-source platform that teaches STEM through a **derive-it-yourself** method: interactive simulations, stepwise derivations on a handwriting canvas, estimates in scientific notation, NumPy solutions and explanations in your own words. Verification is deterministic, using SymPy in the browser.

### 1. Interactive Lessons
The platform features four fully implemented interactive lessons spanning physics, mathematics, and statistics:
*   **L1: The Single Spring (Physics &middot; Oscillations)**
    *   *Path:* `lesson.html?lesson=lessons/physics/oscillations/01-single-spring.json`
    *   *Concept:* Explore Hooke's Law and harmonic motion, derive $\omega = \sqrt{\frac{k}{m}}$ from Newton's second law, and verify it numerically in NumPy.
*   **C0.1: Functions as Machines (Math &middot; Calculus &middot; Pre-Calculus Bridge)**
    *   *Path:* `lesson.html?lesson=lessons/math/calculus/precalculus/01-functions-as-machines.json`
    *   *Concept:* Interactive compositions, decompositions, and inversions of function machines. Serves as the conceptual foundation for the chain rule.
*   **B1: The Unknown Planet (Math &middot; Bayesian Statistics)**
    *   *Path:* `lesson.html?lesson=lessons/math/bayesian-statistics/01-the-unknown-planet.json`
    *   *Concept:* Discover Bayesian inference, learn how beliefs sharpen following a $1/\sqrt{N}$ law of uncertainty, and derive Bayes' theorem.
*   **L-LOOP: How High to Start? (Physics &middot; Mechanics)**
    *   *Path:* `lesson.html?lesson=lessons/physics/oscillations/02-loop-the-loop.json`
    *   *Concept:* Combine energy conservation with centripetal force constraints to derive the minimum drop height ($2.5R$) for a loop-the-loop.

### 2. Hand Derivation Playground
*   *Path:* `playground.html`
*   *Concept:* A standalone equation sandbox allowing students to practice deriving mathematical and physical identities on a freeform canvas. Includes a library of **15+ classic equations** across algebra, calculus, physics, and statistics, complete with progressive hints.

### 3. ROOTLOCK
*   *Path:* `rootlock.html`
*   *Concept:* A keyboard-first, endless quadratic puzzle game. Players discover roots through sum-and-product locks, encoded monic quadratics, signed and repeated roots, and discriminant classification.

---

## Technical Stack

*   **Frontend Core:** Vanilla JS, no heavy frontend frameworks. High-performance HTML5 Canvas with smooth low-latency pointer events for pencil/stylus/touch writing.
*   **Math Rendering:** KaTeX for fast, lightweight LaTeX typesetting.
*   **Code Editor:** CodeMirror for editing Python numerical scripts directly in the browser.
*   **Real-time Handwriting Transcription (VLM):** Supports vision-language model integration (LM Studio for local models like `qwen2-vl-7b-instruct`, or CloudRouter API keys for cloud models) to transcribe handwritten mathematics on the canvas into LaTeX in real-time.
*   **Symbolic Mathematics Engine:** **SymPy** running inside **Pyodide (WebAssembly Python)** completely client-side. Evaluates algebraic and calculus equivalence of derivations at a line-by-line level.
*   **Performance Optimization:** Lazy-loads Pyodide and uses its own email and password accounts with no third-party auth script, remaining entirely **bfcache-friendly** (avoiding costly Python/SymPy reload overhead during back/forward navigation).

---

## Run Locally

Since this is a static vanilla JS site, you can host it using any simple local HTTP server:

```bash
python3 -m http.server 8765
```

Then open [http://localhost:8765](http://localhost:8765) in your web browser. Accounts are hidden on a plain static server.

To run with accounts and settings sync (Cloudflare Worker + local D1):

```bash
npm install
npm run db:migrate:local
npm run dev            # http://localhost:8787
```

See [worker/README.md](worker/README.md) for the account model and deployment.

### Optional: Claude on your own machine as the AI backend

Instead of OpenRouter, the site can send AI calls to the `claude` CLI on a machine you own (it uses that machine's Claude login). `scripts/claude_bridge.mjs` is an OpenAI-style endpoint in front of the CLI: plain completions only, no tools, and every request needs a bearer token.

```bash
BRIDGE_TOKEN=$(openssl rand -hex 32) node scripts/claude_bridge.mjs   # http://127.0.0.1:8791
cloudflared tunnel --url http://127.0.0.1:8791                        # prints a public https URL
```

In Settings choose "Own endpoint", set Endpoint to `<tunnel URL>/v1/chat/completions`, Model to `sonnet`, `opus` or `haiku` (anything else means `sonnet`), and paste the token. Sites other than the deployed one need their origin in `BRIDGE_ORIGINS` (comma-separated).

A quick tunnel gets a new URL each time it starts. For an address that survives restarts, let the site forward to it:

1. Put the token's hash in `worker/wrangler.toml` as `BRIDGE_TOKEN_SHA256` (`printf %s "$BRIDGE_TOKEN" | sha256sum`) and deploy.
2. Start cloudflared with `--metrics 127.0.0.1:8792` and the bridge with `BRIDGE_REGISTER_URL=https://<site>/api/bridge/register` and `BRIDGE_TUNNEL_METRICS=http://127.0.0.1:8792`. The bridge then reports its current tunnel URL to the site every minute.
3. In Settings use the Endpoint `https://<site>/api/bridge/v1/chat/completions`.

The CLI's login can expire on a machine nobody uses interactively. `claude setup-token` makes a long-lived token for that case; give it to the bridge as `CLAUDE_CODE_OAUTH_TOKEN`.

### Optional: a GPU notebook on your own machine

The reader can open a Jupyter notebook for the paper you are reading, running on a machine you own (with its GPU). `scripts/gpu_notebook/setup.sh` sets it up on Linux: JupyterLab and PyTorch in their own venv, bound to 127.0.0.1, reached only through a Cloudflare named tunnel at a fixed hostname (default `notebook.openrnd.dev`), guarded by Cloudflare Access and a Jupyter password. Both run as systemd user services.

```bash
scripts/gpu_notebook/setup.sh install   # venv, JupyterLab, torch (NO_TORCH=1 skips), password, service
scripts/gpu_notebook/setup.sh tunnel    # cloudflared login, tunnel, DNS; then add the Access application it describes
scripts/gpu_notebook/setup.sh start     # starts both; stops the tunnel again if the hostname is not behind Access
```

Then in Settings set GPU notebook to `https://notebook.openrnd.dev`. The ⋯ menu of an open paper gets **Open in Jupyter**, which opens `<server>/why/open` in a new tab: a small server extension (`scripts/gpu_notebook/why_jupyter.py`) makes `why-reader/<title>-<id>.ipynb` the first time (title, a link back to the paper, a GPU check) and opens it in JupyterLab. `setup.sh status`, `check`, `logs` and `stop` help later.

### LLM feature testing

`scripts/feature_test.sh` starts an isolated server (its own D1/R2 state, a seeded account, a fixture paper) and lets a headless Claude test a page in a real browser through Playwright MCP. The tester follows a charter (`.claude/skills/feature-test/charters/<area>.md`), checks results on the server as well as on screen, does an exploratory pass as the charter's persona, and writes a bug list with UX feedback. It has no shell or file tools, only the browser.

```bash
scripts/feature_test.sh --smoke                 # setup check, about $0.30
scripts/feature_test.sh --device ipad           # full reader charter, iPad emulation
OPENROUTER_API_KEY=... scripts/feature_test.sh  # also judges real AI output
```

Reports go to `tests/feature-reports/<run>/` (`report.md`, `findings.json`, `shots/`). In an interactive session, `/feature-test` uses the same method.

Bugs the tester finds are pinned by a deterministic browser suite (no LLM, AI calls stubbed), which runs in about two minutes:

```bash
npm run test:e2e        # tests/e2e/reader.e2e.mjs at iPad portrait size; needs Google Chrome
```

The reader's layout is checked in WebKit (Safari's engine) at iPhone, landscape iPhone, iPad and laptop sizes, in the light and dark themes. It fails on sideways overflow, controls off screen and tap targets under 40 px, and saves a screenshot of every screen to `tests/e2e/out/layout/`:

```bash
npx playwright-core install webkit   # once
npm run test:layout
```

### Adding Lessons
Lessons are authored as structured JSON files inside `lessons/`. You can load a custom lesson by passing it as a query parameter:
`http://localhost:8765/lesson.html?lesson=lessons/physics/oscillations/01-single-spring.json`

---

## Derivation Distillation

The `derivations/` pipeline is offline research infrastructure for turning unreliable generated derivations into verified curriculum artifacts and labeled failure data.

It fits the project by keeping student-facing verification deterministic while using LLMs only as proposal engines. Accepted graphs can become lesson material; rejected graphs become evidence for better rules, prompts, and validators.

```bash
scripts/distill.sh frontier
scripts/distill.sh jobs --limit 10
scripts/distill.sh summarize-batch <batch_id>
```

See `derivations/README.md` for the problem statement and current blockers, and `derivations/DISTILLATION.md` for the pipeline contract.
