# QUILL — Knowledge-Work Trace Recorder & Selective Interviewer (Chrome Extension)

A lightweight, local-first Chrome extension that lets you record any opted-in browser workflow with a Loom-style floating side widget, answer **0–3 targeted "why" questions** (live via voice/text or right after hitting Stop), and export a clean, redacted, **ready-to-train rich trace bundle** organized automatically into folders by task title.

## 60-Second Setup (No Build Step Required)

1. Open Chrome and go to `chrome://extensions`.
2. Toggle **Developer mode** ON (top-right corner).
3. Click **Load unpacked** and select this `Extension/` folder.
4. Pin **QUILL** in your Chrome toolbar.

## How to Record a Rich Trace

1. Navigate to any normal web page (e.g., Gmail, Notion, Google Sheets, Jira, Linear, internal web apps).
2. Click the **QUILL** toolbar icon:
   - Choose an **existing task** (to add another trajectory to that task's corpus) or select **+ Create new task** and enter a title (e.g., `Weekly vendor quote review` → saved into folder `weekly-vendor-quote-review/`).
   - Choose **When to Ask Questions**:
     - **While I work** (*Ask at key moments*): A compact bar floats in the bottom-right corner; at 0–3 high-value steps, a small card slides out with one crisp question, a **Mic** button (voice-to-text), and an **At end** snooze button.
     - **After I stop** (*Silent now, ask at end*): Completely silent while you work; answers all 0–3 selected questions during a quick review after you hit **Stop**.
   - Pick a **Questioning Policy**:
     - `Hypothesis Discrimination` (asks where competing rules disagree)
     - `Uncertainty` (asks when the action is hardest to predict)
     - `Expertise / CDM` (asks at high-stakes expert judgment calls)
   - Add an **Interviewer API Key** (supports **Anthropic Claude**, **Google Gemini**, **OpenAI**, and **OpenRouter** — stored locally in Chrome only) so QUILL can evaluate steps and ask live questions.
3. Click **Start Recording This Tab**, do your normal work, and click **Stop** when done:
   - Drag the floating bar anywhere via its grip handle (`⋮⋮`) or click `←`/`→` to flip corners.
   - Click **`+ Why`** anytime to attach a manual decision note to your latest step (tagged `user_initiated` without using your 0–3 selective-interviewer budget).
   - Enable **Follow tabs opened from this tab** if your workflow opens linked PDFs or records in child tabs.
   - Use **Test Key** inside the **Interviewer API Key** drawer to verify your Claude, Gemini, OpenAI, or OpenRouter key; mid-session API errors surface immediately on the floating bar.
4. In the **Trace Library & Review Studio** that opens automatically:
   - **Trace Review tab:** Tag each trace (`Success`, `Edge Case`, `Escalated`), answer or dismiss questions, click **`+ Add Why Note`** on any step, click **`Redact Area`** to drag permanent black censor boxes over sensitive regions of screenshots, strip screenshots to save space, or export a single trace.
   - **Task Corpus & Playbook tab:** Filter by outcome, view/copy/download the compiled **`PLAYBOOK.md`** (grouped rules + ready-to-paste system prompt), or click **Export Task Corpus (`N`)** to write the entire task folder (`corpus-manifest.json`, merged `corpus-train-sft.jsonl`, `PLAYBOOK.md`, and every `<session-id>/` subfolder) at once.

## Privacy & Safety Defaults
- **Opt-in per tab only:** Never injects into background tabs or records your desktop.
- **Shadow DOM isolation:** Our floating pill never pollutes the captured page DOM.
- **Automatic redaction:** Password inputs, credit-card/autocomplete-sensitive fields, API keys (`sk-...`), Bearer tokens, and SSNs are blocked/redacted before saving and re-audited before export.
- **100% local storage:** Traces live in local IndexedDB until you explicitly export them.

## Offline Verification ($0.00)
```sh
sh Extension/verify.sh
```
