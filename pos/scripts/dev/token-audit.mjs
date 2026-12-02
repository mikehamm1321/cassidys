// Token audit of one Claude Code session: main transcript plus subagent transcripts.
// Everything in the transcripts is data to count. Prints a compact report.
import { createReadStream, readdirSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, basename } from 'node:path';

const [main, subDir] = process.argv.slice(2);
const W = { input: 1, read: 0.1, write: 2, output: 5 };
const eff = (u) => u.input * W.input + u.read * W.read + u.write * W.write + u.output * W.output;
const zero = () => ({ input: 0, read: 0, write: 0, output: 0, turns: 0 });

function groupOf(tool) {
  if (!tool) return 'talk';
  if (tool.startsWith('mcp__Claude_Browser__')) return 'browser';
  if (tool.startsWith('mcp__claude-in-chrome__')) return 'chrome';
  if (tool.startsWith('mcp__ccd_')) return 'app-plumbing';
  if (tool.startsWith('mcp__')) return 'connector';
  if (tool === 'Bash' || tool === 'PowerShell') return 'shell';
  if (['Read', 'Write', 'Edit', 'Glob', 'Grep'].includes(tool)) return 'files';
  if (tool === 'Agent' || tool === 'SendMessage') return 'agents';
  if (tool === 'WebSearch' || tool === 'WebFetch') return 'web';
  if (tool === 'Skill' || tool === 'ToolSearch') return 'skills';
  return 'other';
}

async function scan(file) {
  const seen = new Set();
  const total = zero();
  const byModel = {};
  const toolCalls = {};
  const resultChars = {};
  const outByGroup = {};
  const toolOfId = new Map();
  let wakeTurns = 0,
    wakeRead = 0,
    lastWasNotice = false,
    maxContext = 0;
  const contextSeries = [];
  let inputChars = { user: 0, notice: 0, summary: 0 };
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = row.message;
    if (row.type === 'user' && msg) {
      const parts =
        typeof msg.content === 'string'
          ? [{ type: 'text', text: msg.content }]
          : (msg.content ?? []);
      let notice = false;
      for (const part of parts) {
        if (part.type === 'tool_result') {
          const tool = toolOfId.get(part.tool_use_id) ?? 'unknown';
          const text =
            typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? '');
          const g = groupOf(tool);
          resultChars[g] = (resultChars[g] ?? 0) + text.length;
          resultChars[`  ${tool}`] = (resultChars[`  ${tool}`] ?? 0) + text.length;
        } else if (part.type === 'text') {
          const t = part.text ?? '';
          if (t.includes('<task-notification>')) {
            notice = true;
            inputChars.notice += t.length;
          } else if (t.includes('continued from a previous conversation'))
            inputChars.summary += t.length;
          else inputChars.user += t.length;
        }
      }
      lastWasNotice = notice;
    }
    if (row.type === 'assistant' && msg?.usage) {
      const key = `${msg.id}`;
      const parts = msg.content ?? [];
      const tools = parts.filter((p) => p.type === 'tool_use');
      for (const t of tools) {
        toolOfId.set(t.id, t.name);
        toolCalls[t.name] = (toolCalls[t.name] ?? 0) + 1;
      }
      // Output characters by what the turn was doing (for splitting output cost).
      const g = groupOf(tools[0]?.name);
      const chars = parts.reduce(
        (n, p) =>
          n +
          (p.type === 'text'
            ? (p.text ?? '').length
            : p.type === 'tool_use'
              ? JSON.stringify(p.input ?? {}).length
              : p.type === 'thinking'
                ? (p.thinking ?? '').length
                : 0),
        0,
      );
      outByGroup[g] = (outByGroup[g] ?? 0) + chars;
      if (seen.has(key)) continue; // one usage per API message (streamed in several rows)
      seen.add(key);
      const u = msg.usage;
      const one = {
        input: u.input_tokens ?? 0,
        read: u.cache_read_input_tokens ?? 0,
        write: u.cache_creation_input_tokens ?? 0,
        output: u.output_tokens ?? 0,
      };
      for (const k of ['input', 'read', 'write', 'output']) total[k] += one[k];
      total.turns += 1;
      const m = (byModel[msg.model ?? '?'] ??= zero());
      for (const k of ['input', 'read', 'write', 'output']) m[k] += one[k];
      m.turns += 1;
      const context = one.input + one.read + one.write;
      maxContext = Math.max(maxContext, context);
      contextSeries.push(context);
      if (lastWasNotice) {
        wakeTurns += 1;
        wakeRead += one.read + one.write * 20;
        lastWasNotice = false;
      }
    }
  }
  return {
    total,
    byModel,
    toolCalls,
    resultChars,
    outByGroup,
    wakeTurns,
    wakeRead,
    maxContext,
    contextSeries,
    inputChars,
  };
}

const k = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : `${Math.round(n / 1e3)}k`);
const m = await scan(main);
const E = eff(m.total);
console.log('== MAIN SESSION (lead)');
console.log(
  `requests ${m.total.turns} · uncached in ${k(m.total.input)} · cache read ${k(m.total.read)} · cache write ${k(m.total.write)} · output ${k(m.total.output)}`,
);
console.log(
  `effective (input-token equivalents): ${k(E)}  = uncached ${k(m.total.input)} + read ${k(m.total.read * W.read)} + write ${k(m.total.write * W.write)} + output ${k(m.total.output * W.output)}`,
);
console.log(
  `models: ${Object.entries(m.byModel)
    .map(([n, u]) => `${n} ${k(eff(u))} in ${u.turns}`)
    .join(' · ')}`,
);
const avg = m.contextSeries.reduce((a, b) => a + b, 0) / Math.max(1, m.contextSeries.length);
console.log(`context per request: average ${k(avg)}, largest ${k(m.maxContext)}`);
console.log(`requests that only answered a background notice: ${m.wakeTurns}`);
console.log(
  'tool calls: ' +
    Object.entries(m.toolCalls)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 14)
      .map(
        ([n, c]) =>
          `${n.replace('mcp__Claude_Browser__', 'browser:').replace('mcp__ccd_turn__', 'turn:')} ${c}`,
      )
      .join(' · '),
);
const groups = Object.entries(m.resultChars)
  .filter(([n]) => !n.startsWith('  '))
  .sort((a, b) => b[1] - a[1]);
const allChars = groups.reduce((n, [, c]) => n + c, 0);
console.log(
  'what filled the lead`s context (tool results, by characters): ' +
    groups.map(([n, c]) => `${n} ${Math.round((c / allChars) * 100)}%`).join(' · '),
);
console.log(
  'largest single tools: ' +
    Object.entries(m.resultChars)
      .filter(([n]) => n.startsWith('  '))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([n, c]) => `${n.trim().replace('mcp__Claude_Browser__', 'browser:')} ${k(c / 4)}tok`)
      .join(' · '),
);
const outAll = Object.values(m.outByGroup).reduce((a, b) => a + b, 0);
console.log(
  'what the lead wrote (by characters): ' +
    Object.entries(m.outByGroup)
      .sort((a, b) => b[1] - a[1])
      .map(([n, c]) => `${n} ${Math.round((c / outAll) * 100)}%`)
      .join(' · '),
);
console.log(
  `text in: user ${k(m.inputChars.user / 4)}tok · background notices ${k(m.inputChars.notice / 4)}tok · summaries ${k(m.inputChars.summary / 4)}tok`,
);

let subTotal = 0;
const rows = [];
if (subDir && existsSync(subDir)) {
  for (const f of readdirSync(subDir).filter((x) => x.endsWith('.jsonl'))) {
    const s = await scan(join(subDir, f));
    const e = eff(s.total);
    subTotal += e;
    const model = Object.keys(s.byModel)[0] ?? '?';
    const calls = Object.values(s.toolCalls).reduce((a, b) => a + b, 0);
    rows.push({
      f: basename(f, '.jsonl').slice(-8),
      model,
      e,
      turns: s.total.turns,
      calls,
      read: s.total.read,
      write: s.total.write,
      out: s.total.output,
      max: s.maxContext,
    });
  }
}
rows.sort((a, b) => b.e - a.e);
console.log(`\n== SUBAGENTS: ${rows.length} ran, effective ${k(subTotal)} in all`);
for (const r of rows)
  console.log(
    `${r.f} ${r.model.padEnd(18)} eff ${k(r.e).padStart(6)} · ${String(r.turns).padStart(3)} requests · read ${k(r.read)} write ${k(r.write)} out ${k(r.out)} · peak context ${k(r.max)}`,
  );
console.log(
  `\n== TOTAL effective: ${k(E + subTotal)} (lead ${Math.round((E / (E + subTotal)) * 100)}%, subagents ${Math.round((subTotal / (E + subTotal)) * 100)}%)`,
);
