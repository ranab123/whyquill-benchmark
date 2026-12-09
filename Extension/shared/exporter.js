/**
 * Rich-trace exporter for QUILL.
 *
 * Converts recorded sessions into clean, leak-free bundles ready for
 * Thinking Machines (Tinker LoRA), OpenAI Fine-Tuning, and agent playbooks:
 *   <task-slug>/<session-id>/
 *     manifest.json
 *     events.jsonl
 *     interviews/<policyId>.jsonl
 *     tinker-sft.jsonl
 *     openai-sft.jsonl
 *     train-sft.jsonl
 *     Replay.html
 *     screenshots/step-001-pre.png ...
 */

import { auditExportForSecrets, redactSensitiveText, sanitizeDecisionNote, slugifyTaskTitle } from './privacy.js'

const STUDENT_SYSTEM_PROMPT =
  'Complete the active knowledge-work task independently through the visible browser interface. ' +
  'Inspect the governing records before committing an action. You may include a brief decision note ' +
  '(under 40 words) before selecting one enabled control. Return JSON only with optional note (string), ' +
  'control (integer), and value (string).'

function stripDataUrl(snap, imageFilename, hasImage) {
  if (!snap) return null
  const { screenshotDataUrl, redactedScreenshotDataUrl, ...rest } = snap
  return {
    ...rest,
    image: hasImage && imageFilename ? `screenshots/${imageFilename}` : null
  }
}

function resolveExportScreenshot(snap, stripScreenshots) {
  if (stripScreenshots || !snap) return null
  return snap.redactedScreenshotDataUrl || snap.screenshotDataUrl || null
}

function buildStandaloneReplayHtml(session, activeEvents, publicEvents, interviewRows, { stripScreenshots = false } = {}) {
  const payload = {
    taskTitle: session.taskTitle,
    taskSlug: session.taskSlug,
    sessionId: session.sessionId,
    policyId: session.policyId,
    outcome: session.outcome || null,
    createdAt: session.createdAt,
    events: activeEvents.map((ev, idx) => {
      const pub = publicEvents[idx] || null
      return {
        step: pub?.step || idx + 1,
        stepId: pub?.stepId || ev.stepId,
        time: ev.time,
        action: pub?.action || ev.action,
        preTitle: pub?.pre?.title || '',
        preUrlHost: pub?.pre?.urlHost || '',
        preVisible: pub?.pre?.visible || '',
        preImg: resolveExportScreenshot(ev.pre, stripScreenshots) || '',
        postImg: resolveExportScreenshot(ev.post, stripScreenshots) || '',
        interview: interviewRows.find(r => r.step === (pub?.step || idx + 1)) || null,
        publicEvent: pub
      }
    })
  }
  const safeJson = JSON.stringify(payload).replaceAll('<', '\\u003c')
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>QUILL Replay · ${String(session.taskTitle || 'Trace').replace(/</g, '&lt;')}</title>
<style>
:root{--blue:#0038FF;--bg:#FFFFFF;--stone:#F4F5F8;--stone-deep:#EAECEF;--dark:#0F1116;--dark-accent:#141B30;--ink:#0E1015;--muted:#5A606E;--hairline:rgba(14,16,21,.08);--sans:"Inter",-apple-system,BlinkMacSystemFont,"Helvetica Neue",Arial,sans-serif;--mono:"JetBrains Mono",ui-monospace,SFMono-Regular,Menlo,monospace}
*{box-sizing:border-box}html,body{overflow-x:hidden}body{margin:0;font:14px/1.55 var(--sans);background:var(--bg);color:var(--ink);-webkit-font-smoothing:antialiased}
header{background:var(--bg);border-bottom:1px solid var(--hairline);padding:0 24px;height:60px;display:flex;align-items:center;justify-content:space-between}
.brand{display:flex;align-items:center;gap:14px}.wordmark{font-size:22px;font-weight:800;letter-spacing:-0.055em;color:var(--blue);line-height:.9}
.sep{width:1px;height:18px;background:var(--hairline)}header h1{margin:0;font-size:15px;font-weight:600;letter-spacing:-0.015em}
header small{font:500 11px/1 var(--mono);text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
main{display:grid;grid-template-columns:280px minmax(0,1fr);min-height:calc(100vh - 60px);width:100%}
aside{background:var(--stone);border-right:1px solid var(--hairline);overflow-y:auto;padding:16px;min-width:0}
.step-btn{display:block;width:100%;text-align:left;padding:10px 12px;border:1px solid var(--hairline);border-left:3px solid transparent;border-radius:2px;margin-bottom:6px;background:var(--bg);color:var(--ink);cursor:pointer}
.step-btn:hover{background:var(--stone-deep)}
.step-btn.active{background:var(--dark);color:#FFFFFF;border-color:var(--dark);border-left-color:var(--blue)}
.step-btn.active small{color:#A0A7B4}
.badge{display:inline-block;font:600 9.5px/1 var(--mono);padding:3px 6px;border-radius:1px;background:var(--blue);color:#FFFFFF;letter-spacing:.05em;margin-left:6px}
section{padding:26px 32px;overflow-y:auto;max-width:1040px;width:100%;min-width:0}
.card{background:var(--stone);border-radius:2px;padding:22px 24px;margin-bottom:16px;min-width:0;overflow:hidden}
.card h2{margin:0 0 8px;font-size:22px;font-weight:700;letter-spacing:-0.03em;overflow-wrap:anywhere}
.card h3{margin:16px 0 8px;font:600 10.5px/1 var(--mono);text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.qa{background:var(--dark-accent);color:#FFFFFF;border:1px solid rgba(59,108,255,.36);border-left:3px solid var(--blue);padding:15px 17px;border-radius:2px;margin:14px 0}
.qa-kicker{font:600 10px/1 var(--mono);letter-spacing:.08em;text-transform:uppercase;color:#9BB8FF;margin-bottom:6px}
.qa-note{margin-top:10px;padding:8px 10px;background:rgba(16,185,129,.12);border:1px solid rgba(16,185,129,.28);border-radius:2px;color:#D1FAE5;font-size:13px}
img{width:100%;max-width:100%;max-height:480px;height:auto;object-fit:contain;background:var(--bg);border:1px solid var(--hairline);border-radius:2px;margin-top:4px;display:block}
pre{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;background:var(--bg);border:1px solid var(--hairline);padding:12px;border-radius:2px;font:12px/1.55 var(--mono);max-height:240px;max-width:100%;overflow:auto;margin:0}
</style></head><body>
<header><div class="brand"><span class="wordmark">QUILL</span><span class="sep"></span><h1 id="t"></h1></div><small id="m"></small></header>
<main><aside id="list"></aside><section id="detail"></section></main>
<script>
const DATA=${safeJson};
document.getElementById('t').textContent=DATA.taskTitle;
document.getElementById('m').textContent=DATA.taskSlug+' · '+DATA.events.length+' steps · '+DATA.policyId;
const list=document.getElementById('list'),detail=document.getElementById('detail');
function show(i){
  const ev=DATA.events[i];if(!ev)return;
  Array.from(list.children).forEach((el,idx)=>el.classList.toggle('active',idx===i));
  const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const iv=ev.interview;
  const st=String(ev.step).padStart(2,'0');
  const safeImg=typeof ev.preImg==='string'&&ev.preImg.startsWith('data:image/')?ev.preImg:'';
  detail.innerHTML='<div class="card"><h2>Step '+st+' · '+esc(ev.action?.type||'action')+': '+esc(ev.action?.controlLabel||'')+'</h2>'
    +'<p style="font:500 12px/1.5 var(--mono);color:var(--muted);margin:0">PAGE: '+esc(ev.preTitle)+' ('+esc(ev.preUrlHost)+')'+(ev.action?.inputValue?' · VALUE: <code>'+esc(ev.action.inputValue)+'</code>':'')+'</p>'
    +(iv?'<div class="qa"><div class="qa-kicker">SELECTIVE QUESTION · '+esc((iv.policyId||'').replaceAll('_',' '))+'</div><div style="font-weight:600;font-size:15px">'+esc(iv.question)+'</div>'
      +'<div style="margin-top:8px;color:#D4DBE8"><b>Worker Answer:</b> '+(iv.rawAnswer?esc(iv.rawAnswer):'<i>Unanswered</i>')+'</div>'
      +(iv.decisionNote?'<div class="qa-note"><b>Normalized Training Note (&le;40w):</b> '+esc(iv.decisionNote)+'</div>':'')+'</div>':'')
    +(safeImg?'<h3>Pre-Action Screen</h3><img src="'+safeImg+'">':'')
    +'<h3>Visible Context Excerpt</h3><pre>'+esc(String(ev.preVisible||'').slice(0,2000))+'</pre></div>';
}
DATA.events.forEach((ev,i)=>{
  const esc=s=>String(s??'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
  const b=document.createElement('button');b.className='step-btn';
  b.innerHTML='<b style="font:600 11px/1 var(--mono);letter-spacing:.05em">STEP '+String(ev.step).padStart(2,'0')+'</b>'+(ev.interview?'<span class="badge">Q&amp;A</span>':'')+'<br><small style="font-size:12px">'+esc(String(ev.action?.controlLabel||'Action').slice(0,48))+'</small>';
  b.onclick=()=>show(i);list.appendChild(b);
});
if(DATA.events.length)show(0);
</script></body></html>`
}

/**
 * Converts a generic QUILL SFT row into a Thinking Machines (Tinker) ChatML weighted datum
 * with loss_weight = 0 on system/user prompt tokens and loss_weight = exampleWeight on target.
 */
export function buildTinkerRow(row) {
  const [sysMsg, usrMsg, asstMsg] = row.messages
  const w = Number(row.exampleWeight ?? 1)
  const systemBlock = `<|im_start|>system\n${sysMsg.content}<|im_end|>\n`
  const userBlock = `<|im_start|>user\n${usrMsg.content}<|im_end|>\n<|im_start|>assistant\n`
  const targetBlock = `${asstMsg.content}<|im_end|>\n`
  return {
    schemaVersion: '1.0',
    chatTemplate: 'qwen3.5-chatml',
    taskSlug: row.taskSlug,
    sessionId: row.sessionId,
    outcome: row.outcome || null,
    step: row.step,
    stepId: row.stepId,
    annotated: Boolean(row.annotated),
    noteSource: row.noteSource || null,
    exampleWeight: w,
    chunks: [
      { role: 'system', text: systemBlock, loss_weight: 0 },
      { role: 'user', text: userBlock, loss_weight: 0 },
      { role: 'assistant', text: targetBlock, loss_weight: w }
    ],
    messages: [
      { role: 'system', content: sysMsg.content, loss_weight: 0 },
      { role: 'user', content: usrMsg.content, loss_weight: 0 },
      { role: 'assistant', content: asstMsg.content, loss_weight: w }
    ],
    target: row.target
  }
}

/**
 * Converts a QUILL SFT row into strict OpenAI / Together / Fireworks Fine-Tuning JSONL
 * (3 chat messages with zero extra keys rejected by strict validators).
 */
export function buildOpenAiRow(row) {
  return {
    messages: row.messages.map(m => ({ role: m.role, content: m.content }))
  }
}

/**
 * Generates a ready-to-run Thinking Machines (Tinker) LoRA fine-tuning starter script
 * paired with `corpus-tinker-sft.jsonl`.
 */
export function buildTinkerStarterScript(taskSlug, taskTitle) {
  return `#!/usr/bin/env python3
"""
QUILL -> Thinking Machines (Tinker) LoRA SFT starter script
Task: ${taskTitle} (${taskSlug})

Usage:
  pip install tinker
  export TINKER_API_KEY="your-key"
  python train_tinker.py --data corpus-tinker-sft.jsonl --base-model Qwen/Qwen3.5-4B --epochs 2
"""
import argparse, json, os
import tinker
from tinker import types


def load_tinker_rows(path):
    with open(path, "r", encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def build_datum(row, tokenizer):
    tokens, weights = [], []
    for chunk in row["chunks"]:
        ids = tokenizer.encode(chunk["text"], add_special_tokens=False)
        tokens.extend(ids)
        weights.extend([float(chunk["loss_weight"])] * len(ids))
    return types.Datum(
        model_input=types.ModelInput.from_ints(tokens[:-1]),
        loss_fn_inputs={
            "target_tokens": tinker.TensorData(data=tokens[1:], dtype="int64"),
            "weights": tinker.TensorData(data=weights[1:], dtype="float32"),
        },
    )


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default="corpus-tinker-sft.jsonl")
    ap.add_argument("--base-model", default="Qwen/Qwen3.5-4B")
    ap.add_argument("--rank", type=int, default=16)
    ap.add_argument("--lr", type=float, default=1e-4)
    ap.add_argument("--epochs", type=int, default=2)
    ap.add_argument("--batch-size", type=int, default=8)
    args = ap.parse_args()

    if not os.environ.get("TINKER_API_KEY"):
        raise SystemExit("Set TINKER_API_KEY before running.")

    rows = load_tinker_rows(args.data)
    if not rows:
        raise SystemExit(f"No training examples found in {args.data}")

    client = tinker.ServiceClient()
    trainer = client.create_lora_training_client(base_model=args.base_model, rank=args.rank)
    tokenizer = trainer.get_tokenizer()
    datums = [build_datum(r, tokenizer) for r in rows]
    print(f"Loaded {len(datums)} QUILL training examples for ${taskSlug} ({args.base_model}, rank={args.rank})")

    adam = types.AdamParams(learning_rate=args.lr)
    for epoch in range(args.epochs):
        for i in range(0, len(datums), args.batch_size):
            batch = datums[i : i + args.batch_size]
            fb = trainer.forward_backward(batch, "cross_entropy").result()
            trainer.optim_step(adam).result()
            print(f"epoch {epoch + 1}/{args.epochs} step {i // args.batch_size + 1} metrics={fb.metrics}")

    saved = trainer.save_weights_for_sampler(name=f"quill-${taskSlug}").result()
    print(f"Saved Tinker sampler checkpoint: {saved.path}")


if __name__ == "__main__":
    main()
`
}

/**
 * Builds all export artifacts in memory + verifies zero leaked secrets before writing.
 */
export function buildExportBundle(session, { stripScreenshots = false } = {}) {
  const taskSlug = session.taskSlug || slugifyTaskTitle(session.taskTitle)
  const activeEvents = (session.events || []).filter(ev => !ev.deleted)
  const interviewMap = new Map()
  for (const iv of session.interviews || []) {
    if (iv.selected && !iv.deleted) interviewMap.set(iv.step, iv)
  }

  const screenshots = []
  const publicEvents = []
  const interviewRows = []
  const sftRows = []

  const recentSummary = []
  for (let i = 0; i < activeEvents.length; i++) {
    const ev = activeEvents[i]
    const stepNum = i + 1
    const stepId = `step-${String(stepNum).padStart(3, '0')}`
    const preFile = `${stepId}-pre.png`
    const postFile = `${stepId}-post.png`
    const preImg = resolveExportScreenshot(ev.pre, stripScreenshots)
    const postImg = resolveExportScreenshot(ev.post, stripScreenshots)
    if (preImg) screenshots.push({ filename: preFile, dataUrl: preImg })
    if (postImg) screenshots.push({ filename: postFile, dataUrl: postImg })

    const cleanPre = stripDataUrl(
      {
        ...ev.pre,
        visible: redactSensitiveText(ev.pre?.visible || '').text
      },
      preFile,
      Boolean(preImg)
    )
    const cleanPost = stripDataUrl(
      {
        ...ev.post,
        visible: redactSensitiveText(ev.post?.visible || '').text
      },
      postFile,
      Boolean(postImg)
    )
    const cleanAction = {
      ...ev.action,
      inputValue: redactSensitiveText(ev.action?.inputValue || '').text
    }

    const pubEv = {
      step: stepNum,
      stepId,
      time: ev.time,
      actor: 'human',
      action: cleanAction,
      pre: cleanPre,
      post: cleanPost
    }
    publicEvents.push(pubEv)

    const iv = interviewMap.get(ev.step) || null
    let decisionNote = null
    if (iv) {
      const cleanRaw = redactSensitiveText(iv.rawAnswer || '').text
      decisionNote = cleanRaw ? sanitizeDecisionNote(iv.decisionNote || cleanRaw, { maxWords: 40 }) : null
      interviewRows.push({
        step: stepNum,
        stepId,
        source: iv.source || 'selective_observer',
        policyId: iv.policyId || session.policyId,
        category: iv.category,
        subgoal: iv.subgoal,
        score: iv.score,
        threshold: iv.threshold,
        question: redactSensitiveText(iv.question || '').text,
        answered: Boolean(cleanRaw),
        rawAnswer: cleanRaw,
        decisionNote,
        askedLive: Boolean(iv.askedLive),
        snoozed: Boolean(iv.snoozed)
      })
    }

    // Build ready-to-train SFT example (compatible with Tinker / ChatML / OpenAI fine-tuning)
    const studentInput = {
      taskTitle: session.taskTitle,
      recentSteps: recentSummary.slice(-10),
      currentScreen: {
        title: cleanPre?.title || '',
        urlHost: cleanPre?.urlHost || '',
        content: String(cleanPre?.visible || '').slice(0, 3500)
      },
      controls: cleanPre?.controls || []
    }
    const targetObj = {}
    if (decisionNote) targetObj.note = decisionNote
    targetObj.control = Number(cleanAction.controlIndex || 1)
    targetObj.value = String(cleanAction.inputValue || '')

    sftRows.push({
      schemaVersion: '1.0',
      source: 'quill_extension',
      taskSlug,
      sessionId: session.sessionId,
      outcome: session.outcome || null,
      noteSource: decisionNote ? (iv?.source || 'selective_observer') : null,
      step: stepNum,
      stepId,
      annotated: Boolean(decisionNote),
      exampleWeight: decisionNote ? 3 : 1,
      messages: [
        { role: 'system', content: STUDENT_SYSTEM_PROMPT, loss_weight: 0 },
        { role: 'user', content: JSON.stringify(studentInput), loss_weight: 0 },
        { role: 'assistant', content: JSON.stringify(targetObj), loss_weight: 1 }
      ],
      target: targetObj
    })

    recentSummary.push({
      step: stepNum,
      page: cleanPre?.title || '',
      action: `${cleanAction.type}: ${cleanAction.controlLabel}${cleanAction.inputValue ? ` = "${cleanAction.inputValue}"` : ''}`
    })
  }

  const manifest = {
    schemaVersion: '1.0',
    exporter: 'quill-chrome-extension',
    sessionId: session.sessionId,
    taskTitle: session.taskTitle,
    taskSlug,
    outcome: session.outcome || null,
    policyId: session.policyId,
    interviewMode: session.interviewMode,
    screenshotsStripped: Boolean(stripScreenshots),
    createdAt: session.createdAt,
    stoppedAt: session.stoppedAt || new Date().toISOString(),
    stepCount: publicEvents.length,
    questionsSelected: interviewRows.length,
    questionsAnswered: interviewRows.filter(r => r.answered).length,
    selectiveNotes: interviewRows.filter(r => r.answered && r.source !== 'user_initiated').length,
    userInitiatedNotes: interviewRows.filter(r => r.answered && r.source === 'user_initiated').length,
    files: {
      public: stripScreenshots
        ? ['manifest.json', 'events.jsonl', 'Replay.html']
        : ['manifest.json', 'events.jsonl', 'Replay.html', 'screenshots/*.png'],
      interviews: [`interviews/${session.policyId || 'hypothesis_discrimination'}.jsonl`],
      training: ['tinker-sft.jsonl', 'openai-sft.jsonl', 'train-sft.jsonl']
    }
  }

  const eventsJsonl = publicEvents.map(r => JSON.stringify(r)).join('\n') + (publicEvents.length ? '\n' : '')
  const interviewsJsonl = interviewRows.map(r => JSON.stringify(r)).join('\n') + (interviewRows.length ? '\n' : '')
  const trainSftJsonl = sftRows.map(r => JSON.stringify(r)).join('\n') + (sftRows.length ? '\n' : '')
  const tinkerSftJsonl = sftRows.map(r => JSON.stringify(buildTinkerRow(r))).join('\n') + (sftRows.length ? '\n' : '')
  const openaiSftJsonl = sftRows.map(r => JSON.stringify(buildOpenAiRow(r))).join('\n') + (sftRows.length ? '\n' : '')
  const manifestJson = JSON.stringify(manifest, null, 2) + '\n'
  const replayHtml = buildStandaloneReplayHtml(session, activeEvents, publicEvents, interviewRows, { stripScreenshots })

  const secretAudit = auditExportForSecrets(eventsJsonl + '\n' + interviewsJsonl + '\n' + trainSftJsonl)

  return {
    taskSlug,
    sessionId: session.sessionId,
    manifest,
    secretAudit,
    files: {
      'manifest.json': manifestJson,
      'events.jsonl': eventsJsonl,
      [`interviews/${session.policyId || 'hypothesis_discrimination'}.jsonl`]: interviewsJsonl,
      'tinker-sft.jsonl': tinkerSftJsonl,
      'openai-sft.jsonl': openaiSftJsonl,
      'train-sft.jsonl': trainSftJsonl,
      'Replay.html': replayHtml
    },
    screenshots
  }
}

const SUBGOAL_STAGE_LABELS = Object.freeze({
  verify_authority_and_policy: 'Policy & Authority Checks',
  verify_demand_and_scope: 'Demand & Scope Verification',
  verify_supplier_commitments: 'Commitments, Quotes & Schedules',
  verify_inventory_and_logistics: 'Inventory & Logistics Checks',
  formulate_and_commit: 'Final Decision & Commitment Rules',
  intake_request: 'Intake & Triage Rules',
  general_work: 'General Workflow Rules'
})

/**
 * Compiles all answered <=40w decision notes across a task's sessions into a clean,
 * ready-to-paste Markdown Playbook / SOP & System Prompt.
 */
export function buildTaskPlaybookMarkdown(sessions = [], { outcomeFilter = 'all' } = {}) {
  const filtered = filterSessionsByOutcome(sessions, outcomeFilter)
  const taskTitle = filtered[0]?.taskTitle || sessions[0]?.taskTitle || 'Untitled Task'
  const taskSlug = filtered[0]?.taskSlug || sessions[0]?.taskSlug || slugifyTaskTitle(taskTitle)

  const seenNorm = new Set()
  const grouped = new Map()
  const outcomeCounts = { success: 0, edge_case: 0, escalated: 0, untagged: 0 }
  let totalSteps = 0
  let totalRules = 0

  for (const s of filtered) {
    const outKey = s.outcome && outcomeCounts[s.outcome] !== undefined ? s.outcome : 'untagged'
    outcomeCounts[outKey] += 1
    totalSteps += (s.events || []).filter(e => !e.deleted).length

    for (const iv of s.interviews || []) {
      if (!iv.selected || iv.deleted) continue
      const cleanRaw = redactSensitiveText(iv.rawAnswer || '').text.trim()
      if (!cleanRaw) continue
      const note = sanitizeDecisionNote(iv.decisionNote || cleanRaw, { maxWords: 40 })
      if (!note) continue
      const dedupeKey = note.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
      if (seenNorm.has(dedupeKey)) continue
      seenNorm.add(dedupeKey)

      const stage = SUBGOAL_STAGE_LABELS[iv.subgoal] || SUBGOAL_STAGE_LABELS.general_work
      if (!grouped.has(stage)) grouped.set(stage, [])
      const ev = (s.events || []).find(e => e.step === iv.step)
      grouped.get(stage).push({
        note,
        actionLabel: ev?.action?.controlLabel || iv.category || 'Step',
        outcome: s.outcome || null,
        source: iv.source || 'selective_observer'
      })
      totalRules += 1
    }
  }

  const lines = [
    `# ${taskTitle} — Distilled Playbook`,
    '',
    `> Generated by **QUILL** from **${filtered.length}** recorded trace${filtered.length === 1 ? '' : 's'} (\`${taskSlug}/\`, ${totalSteps} steps, ${totalRules} decision rule${totalRules === 1 ? '' : 's'}).`,
    `> Outcomes: ${outcomeCounts.success} success · ${outcomeCounts.edge_case} edge case · ${outcomeCounts.escalated} escalated · ${outcomeCounts.untagged} untagged`,
    ''
  ]

  if (!totalRules) {
    lines.push('_No answered decision notes yet. Answer selective questions or add `+ Why` notes in QUILL to populate this playbook._', '')
  } else {
    lines.push('## Decision Rules by Stage', '')
    for (const [stage, items] of grouped.entries()) {
      lines.push(`### ${stage}`, '')
      for (const item of items) {
        const tag = item.outcome ? ` _[${item.outcome.replace('_', ' ')}]_` : ''
        lines.push(`- ${item.note}${tag}`)
      }
      lines.push('')
    }

    lines.push('## Ready-to-Paste Agent System Prompt', '', '```text')
    lines.push(`You are executing the "${taskTitle}" workflow. Follow these verified decision rules before committing an action:`)
    let idx = 1
    for (const items of grouped.values()) {
      for (const item of items) {
        lines.push(`${idx}. ${item.note}`)
        idx += 1
      }
    }
    lines.push('```', '')
  }

  return lines.join('\n')
}

export function filterSessionsByOutcome(sessions = [], outcomeFilter = 'all') {
  if (!outcomeFilter || outcomeFilter === 'all') return sessions
  return sessions.filter(s => (s.outcome || 'untagged') === outcomeFilter)
}

/**
 * Builds a complete Task Corpus export bundle combining all matching traces for a task:
 *   <task-slug>/
 *     corpus-manifest.json
 *     corpus-train-sft.jsonl
 *     PLAYBOOK.md
 *     <session-id>/... (every included session bundle)
 */
export function buildTaskCorpusBundle(sessions = [], { outcomeFilter = 'all', stripScreenshots = false } = {}) {
  const included = filterSessionsByOutcome(sessions, outcomeFilter)
  const taskTitle = included[0]?.taskTitle || sessions[0]?.taskTitle || 'Untitled Task'
  const taskSlug = included[0]?.taskSlug || sessions[0]?.taskSlug || slugifyTaskTitle(taskTitle)

  const sessionBundles = included.map(s => buildExportBundle(s, { stripScreenshots }))
  const joinLines = key => {
    const joined = sessionBundles
      .map(b => b.files[key].trim())
      .filter(Boolean)
      .join('\n')
    return joined ? joined + '\n' : ''
  }
  const corpusTrainSftJsonl = joinLines('train-sft.jsonl')
  const corpusTinkerSftJsonl = joinLines('tinker-sft.jsonl')
  const corpusOpenAiSftJsonl = joinLines('openai-sft.jsonl')
  const playbookMd = buildTaskPlaybookMarkdown(included, { outcomeFilter: 'all' })
  const tinkerScript = buildTinkerStarterScript(taskSlug, taskTitle)

  const allIssues = []
  for (const b of sessionBundles) {
    if (!b.secretAudit.ok) {
      allIssues.push(...b.secretAudit.issues.map(iss => `${b.sessionId}: ${iss}`))
    }
  }
  const playbookAudit = auditExportForSecrets(playbookMd)
  if (!playbookAudit.ok) allIssues.push(...playbookAudit.issues.map(iss => `PLAYBOOK.md: ${iss}`))

  const corpusManifest = {
    schemaVersion: '1.0',
    exporter: 'quill-chrome-extension',
    taskTitle,
    taskSlug,
    outcomeFilter,
    screenshotsStripped: Boolean(stripScreenshots),
    exportedAt: new Date().toISOString(),
    traceCount: sessionBundles.length,
    totalSteps: sessionBundles.reduce((acc, b) => acc + (b.manifest.stepCount || 0), 0),
    totalQuestionsAnswered: sessionBundles.reduce((acc, b) => acc + (b.manifest.questionsAnswered || 0), 0),
    sessions: sessionBundles.map(b => ({
      sessionId: b.sessionId,
      outcome: b.manifest.outcome,
      stepCount: b.manifest.stepCount,
      questionsAnswered: b.manifest.questionsAnswered,
      createdAt: b.manifest.createdAt
    }))
  }

  return {
    taskTitle,
    taskSlug,
    corpusManifest,
    secretAudit: { ok: allIssues.length === 0, issues: allIssues },
    rootFiles: {
      'corpus-manifest.json': JSON.stringify(corpusManifest, null, 2) + '\n',
      'corpus-tinker-sft.jsonl': corpusTinkerSftJsonl,
      'corpus-openai-sft.jsonl': corpusOpenAiSftJsonl,
      'corpus-train-sft.jsonl': corpusTrainSftJsonl,
      'train_tinker.py': tinkerScript,
      'PLAYBOOK.md': playbookMd
    },
    sessionBundles
  }
}

function dataUrlToBlob(dataUrl) {
  const [header, b64] = String(dataUrl).split(',')
  const mime = (header.match(/data:([^;]+)/) || [])[1] || 'image/png'
  const bin = atob(b64)
  const arr = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
  return new Blob([arr], { type: mime })
}

async function writeSessionBundleIntoDir(bundle, taskDir) {
  const sessionDir = await taskDir.getDirectoryHandle(bundle.sessionId, { create: true })
  const interviewsDir = await sessionDir.getDirectoryHandle('interviews', { create: true })

  for (const [relPath, content] of Object.entries(bundle.files)) {
    const parts = relPath.split('/')
    const targetDir = parts.length === 2 && parts[0] === 'interviews' ? interviewsDir : sessionDir
    const fh = await targetDir.getFileHandle(parts[parts.length - 1], { create: true })
    const writable = await fh.createWritable()
    await writable.write(content)
    await writable.close()
  }

  if (bundle.screenshots.length) {
    const shotsDir = await sessionDir.getDirectoryHandle('screenshots', { create: true })
    for (const shot of bundle.screenshots) {
      const fh = await shotsDir.getFileHandle(shot.filename, { create: true })
      const writable = await fh.createWritable()
      await writable.write(dataUrlToBlob(shot.dataUrl))
      await writable.close()
    }
  }
}

/**
 * Writes a single exported trace bundle into `<pickedRoot>/<task-slug>/<session-id>/`
 * using the browser's File System Access API (`window.showDirectoryPicker`).
 */
export async function saveBundleToFolder(bundle, rootDirHandle) {
  const taskDir = await rootDirHandle.getDirectoryHandle(bundle.taskSlug, { create: true })
  await writeSessionBundleIntoDir(bundle, taskDir)
  return `${bundle.taskSlug}/${bundle.sessionId}`
}

/**
 * Writes an entire task corpus (`corpus-manifest.json`, `corpus-train-sft.jsonl`,
 * `PLAYBOOK.md`, plus every `<session-id>/` subfolder) into `<pickedRoot>/<task-slug>/`.
 */
export async function saveCorpusBundleToFolder(corpusBundle, rootDirHandle) {
  const taskDir = await rootDirHandle.getDirectoryHandle(corpusBundle.taskSlug, { create: true })
  for (const [filename, content] of Object.entries(corpusBundle.rootFiles)) {
    const fh = await taskDir.getFileHandle(filename, { create: true })
    const writable = await fh.createWritable()
    await writable.write(content)
    await writable.close()
  }
  for (const bundle of corpusBundle.sessionBundles) {
    await writeSessionBundleIntoDir(bundle, taskDir)
  }
  return `${corpusBundle.taskSlug}/`
}
