import readline from 'node:readline';
import path from 'node:path';
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync, lstatSync, renameSync, openSync, readSync, closeSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig, createProvider, createRegistry, runAgentLoop, buildSystemPrompt, groupTools, fetchSkill, listPlugins, getPlugin, saveResearch, getResearch, searchResearch, lessonGate, sandboxEnabled, probeSandbox } from '../../core/src/index.js';
import { buildSteering } from '../../core/src/eq/eq-layer.js';

const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s) => `\x1b[36m${s}\x1b[0m`;
const red = (s) => `\x1b[31m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const trunc = (s, n = 400) => (String(s).length > n ? `${String(s).slice(0, n)}…` : String(s));

export function assertNotSymlink(p) {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) throw new Error(`refusing symlinked path: ${p}`);
  // A hardlinked target would let a write truncate a file outside the
  // workspace through the second name; refuse those too (files only —
  // directories legitimately have nlink > 1).
  if (st?.isFile() && st.nlink !== 1) throw new Error(`refusing hardlinked path: ${p}`);
}

/** Write via a sibling temp file + rename, so neither a symlinked nor a
 * hardlinked destination is ever written through. */
export function writeFileSafeSync(target, data) {
  assertNotSymlink(target);
  const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
}

export function persistSkillSources(cfile, sources) {
  assertNotSymlink(cfile);
  let cur = {};
  try {
    cur = JSON.parse(readFileSync(cfile, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  cur.skills = { sources };
  writeFileSafeSync(cfile, JSON.stringify(cur, null, 2));
}

const HELP = [
  'Commands:',
  '  /help     help              /model  model info',
  '  /clear    clear chat        /tools  tool list [filter]',
  '  /plugins  plugin list       /skills loaded skills',
  '  /sessions [no|del no|ren no title]  list / switch / delete / rename sessions',
  '  /save     save chat as .md',
  '  /research inspect latest run evidence, hypotheses and reviews',
  '  /memory save [label] | search [query] | get <id>',
  '  /lesson stats | preflight | export',
  '  /sandbox  local process isolation status',
  '  /test     test model connection',
  '  /exit     exit',
].join('\n');

export async function startRepl(argv = [], { chatgpt, connection = chatgpt } = {}) {
  const wi = argv.indexOf('--workspace');
  if (wi !== -1 && (!argv[wi + 1] || argv[wi + 1].startsWith('-'))) throw new Error('--workspace requires a directory value');
  const workspace = wi !== -1 ? path.resolve(argv[wi + 1]) : process.cwd();
  process.chdir(workspace);

  const cfg = loadConfig(workspace);
  if(argv.includes('--sandbox'))cfg.agent.sandbox={enabled:true};
  let sandboxStatus={enabled:false};
  if(sandboxEnabled(cfg)){
    sandboxStatus=await probeSandbox(cfg.agent.workspaceRoot);
    console.log('Local process sandbox enabled: Bubblewrap | read-only project | isolated network');
  }
  if(connection){
    // Never store plan access tokens in workspace settings or pass them to tools.
    cfg.model={provider:connection.kind??'chatgpt-plan',baseUrl:connection.provider.baseUrl,name:connection.model,stream:true};
    // Keep risky tool approval mandatory in subscription mode.
    cfg.policies={...cfg.policies,autoApprove:['read_file','list_dir','search_files']};
  }
  const providerForTurn=()=>connection?.provider??createProvider(cfg.model);
  const messages = [{ role: 'system', content: buildSystemPrompt(cfg) }];

  // Session history: most recent session file
  const sessionsDir = path.join(cfg.agent.workspaceRoot, '.sci-agent-sessions');
  let sessionFile = null;
  let sessionTitle = 'default';
  let loadedMsgs = 0;
  // Rank/list sessions from a 4 KiB head sniff (id/title/updatedAt/count
  // live there for files this REPL writes) instead of parsing every file's
  // full message history. Files without the head fields (older envelopes,
  // renamed titles past the sniff window) fall back to a full parse.
  const sessionHeads = () => {
    const heads = [];
    for (const f of readdirSync(sessionsDir).filter((name) => name.endsWith('.json'))) {
      const full = path.join(sessionsDir, f);
      try {
        const fd = openSync(full, 'r');
        let head = '';
        try {
          const buf = Buffer.alloc(4096);
          const bytes = readSync(fd, buf, 0, buf.length, 0);
          head = buf.toString('utf8', 0, bytes);
        } finally {
          closeSync(fd);
        }
        const updatedAt = /"updatedAt"\s*:\s*"([^"]*)"/.exec(head)?.[1];
        const title = /"title"\s*:\s*"([^"]*)"/.exec(head)?.[1];
        const messageCount = /"message_count"\s*:\s*(\d+)/.exec(head)?.[1];
        if (updatedAt !== undefined && title !== undefined && messageCount !== undefined) {
          heads.push({ f, path: full, title, updatedAt, messageCount: Number(messageCount) });
          continue;
        }
        const d = JSON.parse(readFileSync(full, 'utf8'));
        heads.push({
          f,
          path: full,
          title: String(d.title ?? f),
          updatedAt: String(d.updatedAt ?? ''),
          messageCount: Array.isArray(d.messages) ? d.messages.length : 0,
        });
      } catch {
        // Skip unreadable/corrupt entries, like the previous full scan.
      }
    }
    return heads.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  };
  try {
    if(connection)throw new Error('Separate ephemeral connected-provider chat');
    assertNotSymlink(sessionsDir);
    const candidates = sessionHeads();
    for (const candidate of candidates) {
      let parsed;
      try {
        parsed = JSON.parse(readFileSync(path.join(sessionsDir, candidate.f), 'utf8'));
      } catch {
        continue;
      }
      if (Array.isArray(parsed.messages) && parsed.messages.length) {
        sessionFile = path.join(sessionsDir, candidate.f);
        sessionTitle = String(parsed.title ?? 'default');
        messages.length = 0;
        messages.push(...parsed.messages);
        loadedMsgs = parsed.messages.length;
      }
      break;
    }
  } catch (e) {
    console.log(red(`⚠ session history could not be loaded: ${trunc(e.message, 140)}`));
  }
  // Skills configured in sci-agent.config.json are fetched at startup and
  // appended to the system prompt (buildSystemPrompt alone never saw them).
  const loadedSkills = [];
  const refreshSystemPrompt = () => {
    const content = buildSystemPrompt(cfg, loadedSkills);
    if (messages[0]?.role === 'system') messages[0].content = content;
    else messages.unshift({ role: 'system', content });
  };
  // Fetch concurrently (order preserved): startup previously paid each
  // source's latency serially (~1s for 9 sources).
  const skillResults = await Promise.all(
    (cfg.skills?.sources ?? []).map(async (source) => {
      try {
        return await fetchSkill(source);
      } catch (e) {
        console.log(red(`✕ skill ${source}: ${trunc(e.message, 140)}`));
        return null;
      }
    }),
  );
  for (const skill of skillResults) if (skill) loadedSkills.push(skill);
  if (loadedSkills.length) refreshSystemPrompt();
  const saveHistory = () => {
    if(connection)return;
    try {
      assertNotSymlink(sessionsDir);
      mkdirSync(sessionsDir, { recursive: true });
      if (sessionFile) {
        writeFileSafeSync(
          sessionFile,
          JSON.stringify({ id: path.basename(sessionFile, '.json'), title: sessionTitle, updatedAt: new Date().toISOString(), message_count: messages.length, messages }),
        );
      } else {
        const fresh = path.join(sessionsDir, 'default.json');
        writeFileSafeSync(
          fresh,
          JSON.stringify({ id: 'default', title: sessionTitle, updatedAt: new Date().toISOString(), message_count: messages.length, messages }),
        );
        // Adopt the new file as the current session only after the write succeeded, so a
        // failed write can never leave the session pointing at a file that was not created.
        sessionFile = fresh;
      }
      return true;
    } catch (e) {
      console.log(red(`⚠ session save failed: ${trunc(e.message, 140)}`));
      return false;
    }
  };
  const listSessionFiles = () => {
    try {
      assertNotSymlink(sessionsDir);
      return sessionHeads().map((h) => ({
        path: h.path,
        title: h.title,
        date: h.updatedAt.slice(0, 16).replace('T', ' '),
        messageCount: h.messageCount,
      }));
    } catch {
      return [];
    }
  };

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

  // Approval prompts are queued so parallel sub-agents never overlap
  let approvalQueue = Promise.resolve();
  const approveSerial = (name, args) => {
    const run = approvalQueue.then(async () => {
      const argsJson = JSON.stringify(args);
      const shown = argsJson.length > 2000
        ? `${argsJson.slice(0, 2000)}… [truncated for display — full ${argsJson.length} chars]`
        : argsJson;
      const a = await ask(`\n${bold('[Approve]')} ${name} ${shown} (y/n) `);
      return /^(e(vet)?|y(es)?)$/i.test(a.trim());
    });
    approvalQueue = run.then(() => {}, () => {});
    return run;
  };

  const registry = createRegistry({ cfg, approve: approveSerial });

  let pendingNewline = false;
  const flushLine = () => {
    if (pendingNewline) {
      process.stdout.write('\n');
      pendingNewline = false;
    }
  };
  // Lightweight terminal markdown: code blocks cyan, headings/bold, `code` cyan
  const mdTerm = (s) =>
    String(s)
      .replace(/```(\w*)\n?([\s\S]*?)```/g, (m, lang, code) => `\n${dim(`── ${lang || 'code'} ──────────`)}\n${cyan(code.trimEnd())}\n${dim('──────────────')}`)
      .replace(/`([^`\n]+)`/g, cyan('$1'))
      .replace(/\*\*([^*\n]+)\*\*/g, bold('$1'))
      .replace(/^### (.*)$/gm, (m1, h) => bold(h))
      .replace(/^## (.*)$/gm, (m1, h) => bold(h));

  // Line-by-line markdown polish while streaming: code blocks cyan, headings/bold
  let mdLineBuf = '';
  let mdInCode = false;
  const styleLine = (line) => {
    if (/^\s*```/.test(line)) {
      mdInCode = !mdInCode;
      return dim(`── ${line.trim().replace(/^```/, '') || 'code'} ──`);
    }
    if (mdInCode) return cyan(line);
    let s = line;
    s = s.replace(/\bhttps?:\/\/\S+/g, (u) => cyan(u));
    s = s.replace(/`([^`]+)`/g, cyan('$1'));
    s = s.replace(/\*\*([^*]+)\*\*/g, bold('$1'));
    if (/^#{1,3} /.test(s)) return bold(s);
    return s;
  };
  const feedStreamText = (text) => {
    mdLineBuf += text;
    let idx;
    while ((idx = mdLineBuf.indexOf('\n')) !== -1) {
      process.stdout.write(styleLine(mdLineBuf.slice(0, idx)) + '\n');
      mdLineBuf = mdLineBuf.slice(idx + 1);
    }
  };
  const flushStreamText = () => {
    if (mdLineBuf) {
      process.stdout.write(styleLine(mdLineBuf) + '\n');
      mdLineBuf = '';
    }
    pendingNewline = false;
  };

  const printEvent = (ev) => {
    if (ev.type === 'reasoning') {
      flushLine();
      console.log(dim(`🧠 ${trunc(ev.text, 600)}`));
    } else if (ev.type === 'reasoning_delta') {
      process.stdout.write(dim(ev.text));
      pendingNewline = true;
    } else if (ev.type === 'text_delta') {
      feedStreamText(ev.text);
      pendingNewline = mdLineBuf.length > 0;
    } else if (ev.type === 'text') {
      flushLine();
      flushStreamText();
      console.log(mdTerm(ev.text));
    } else if (ev.type === 'info') {
      flushLine();
      console.log(dim(ev.text));
    } else if (ev.type === 'tool_call') {
      flushLine();
      flushStreamText();
      console.log(cyan(`\n→ ${ev.name} ${trunc(JSON.stringify(ev.args), 300)}`));
    } else if (ev.type === 'tool_result') {
      flushLine();
      console.log(ev.ok ? dim(`← ${ev.evidenceId ? '[' + ev.evidenceId + '] ' : ''}${trunc(ev.output, 500)}`) : red(`← ${trunc(ev.output, 500)}`));
    } else if (ev.type === 'error') {
      flushLine();
      console.log(red(`Error: ${ev.text}`));
    } else if (ev.type === 'warning') {
      flushLine();
      console.log(red(`⚠ ${ev.text}`));
    } else if (ev.type === 'step') {
      flushLine();
      console.log(dim(`— step ${ev.step}/${ev.maxSteps} —`));
    } else if (ev.type === 'task_start') {
      flushLine();
      console.log(dim(`▶ Sub-agent started: ${trunc(ev.prompt, 120)}`));
    } else if (ev.type === 'task_end') {
      flushLine();
      console.log(dim(`■ Sub-agent finished: ${trunc(ev.prompt, 80)}`));
    } else if (ev.type === 'sub_event') {
      flushLine();
      const e = ev.ev ?? {};
      const what =
        e.type === 'tool_call'
          ? `tool → ${e.name}`
          : e.type === 'text'
            ? trunc(e.text, 150)
            : e.type === 'error'
              ? `error: ${trunc(e.text, 100)}`
              : e.type;
      console.log(dim(`  ↳ ${trunc(ev.prompt, 40)} · ${what}`));
    }
  };

  let latestResearch = null;
  let latestResearchStatus = 'partial';
  async function handle(input) {
    latestResearch = null;
    messages.push({ role: 'user', content: input });
    console.log(dim(`[${new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}]`));
    mdLineBuf = '';
    mdInCode = false;
    try {
      // eq-layer steering: runs before the model call; silently skipped on error.
      let systemExtra;
      try {
        const steer = sandboxEnabled(cfg)?null:await buildSteering({ messages: messages.slice(-6), workspaceRoot: cfg.agent.workspaceRoot });
        if (steer?.steering) {
          systemExtra = steer.steering;
          console.log(dim(`eq-layer: steering applied (${steer.source})`));
        }
      } catch {}
      if(sandboxEnabled(cfg))systemExtra=[systemExtra,'Local process sandbox is enabled for run_command, python_eval and scientific_compute. Project is mounted read-only at /workspace; use /tmp for temporary output. Network is isolated. Use approved file tools for persistent changes. External CLI bridges are disabled. Other trusted tools and the model provider run outside this subprocess sandbox.'].filter(Boolean).join('\n');
      const provider = providerForTurn();
      const result = await runAgentLoop({ provider, registry, messages, maxSteps: cfg.agent.maxSteps, onEvent: printEvent, systemExtra });
      latestResearch = result.research;
      latestResearchStatus = result.unverified ? 'withheld' : result.done ? 'completed' : 'partial';
    } catch (e) {
      console.log(red(`Error: ${e.message}`));
    }
    flushStreamText();
    saveHistory();
    console.log();
  }

  const version = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8'),
  ).version;
  console.log(bold(`Sci-Agent v${version} — scientific coding agent`));
  console.log(`Model: ${cfg.model.provider} @ ${cfg.model.baseUrl} (${cfg.model.name})`);
  console.log(`Workspace: ${cfg.agent.workspaceRoot} | Tools: ${registry.tools.length}`);
  console.log(dim(HELP));
  if(connection)console.log(connection.label+' '+(connection.email??'')+(connection.usageUrl?' | Account usage: '+connection.usageUrl:''));
  if (loadedMsgs) console.log(dim(`Previous session loaded (${loadedMsgs - 1} messages) — /clear to reset.`));

  const once = argv.indexOf('--prompt');
  if (once !== -1 && !argv[once + 1]) throw new Error('--prompt requires a prompt value');
  if (once !== -1 && argv[once + 1]) {
    await handle(argv[once + 1]);
    rl.close();
    return;
  }

  let busy = false;
  rl.setPrompt('sci> ');
  rl.prompt();
  rl.on('line', async (line) => {
    const input = line.trim();
    if (!input) {
      rl.prompt();
      return;
    }
    if (busy) {
      console.log(dim('(previous task running; please wait)'));
      return;
    }
    try {
      if (input === '/exit') {
        rl.close();
        return;
      }
      if (input === '/help') console.log(HELP);
      else if (input === '/sandbox') console.log(JSON.stringify(sandboxStatus,null,2));
      else if (input === '/model') {
        console.log(JSON.stringify({ ...cfg.model, apiKey: cfg.model.apiKey ? '(set)' : '' }, null, 2));
      } else if (input === '/memory' || input.startsWith('/memory ')) {
        busy = true;
        try {
          const [action,...tail]=input.slice('/memory'.length).trim().split(/\s+/);
          const value=tail.join(' ');
          if(action==='save'){
            if(!latestResearch)throw new Error('No latest research snapshot');
            console.log(JSON.stringify(await saveResearch(cfg.agent.workspaceRoot,latestResearch,{label:value,status:latestResearchStatus}),null,2));
          } else if(action==='search'||!action){
            console.log(JSON.stringify(await searchResearch(cfg.agent.workspaceRoot,value),null,2));
          } else if(action==='get'){
            console.log(JSON.stringify(await getResearch(cfg.agent.workspaceRoot,value),null,2));
          } else throw new Error('Usage: /memory save [label] | search [query] | get <id>');
        } finally { busy = false; }
      } else if (input === '/lesson' || input.startsWith('/lesson ')) {
        const action=input.slice('/lesson'.length).trim() || 'stats';
        if(!['stats','preflight','export'].includes(action))throw new Error('Usage: /lesson stats | preflight | export');
        busy = true;
        try {
          const result=await lessonGate(cfg.agent.workspaceRoot,action);
          console.log(result.code===0?result.output:red(result.output||result.diagnostic));
        } finally { busy = false; }
      } else if (input === '/research') {
        console.log(latestResearch ? JSON.stringify(latestResearch, null, 2) : 'No research state for the latest run.');
      } else if (input === '/tools' || input.startsWith('/tools ')) {
        // Optional filter: terms separated
        // by | are OR'd, space-separated words are AND'd (case-insensitive substrings).
        const filter = input.slice('/tools'.length).trim().toLowerCase();
        const terms = filter.split('|').map((s) => s.trim()).filter(Boolean);
        const matches = (t) => {
          if (!terms.length) return true;
          const text = `${t.name} ${t.description}`.toLowerCase();
          return terms.some((term) => term.split(/\s+/).every((w) => text.includes(w)));
        };
        const groups = groupTools(registry.list().filter(matches));
        if (!groups.size) console.log(dim(`No tools match "${filter}".`));
        for (const [title, tools] of groups) {
          console.log(bold(`${title} (${tools.length})`));
          for (const t of tools) {
            console.log(`  ${t.name === 'task' ? cyan(t.name) : t.name}${t.needsApproval ? dim(' (requires approval)') : ''} — ${t.description}`);
          }
        }
      } else if (input === '/plugins') {
        // Registered plugins with per-plugin tool counts; registry itself comes from
        // createRegistry({ cfg, approve }) at startup (same source /tools uses).
        try {
          const plugins = listPlugins();
          let total = 0;
          for (const p of plugins) {
            const n = (getPlugin(p.name)?.tools ?? []).length;
            total += n;
            console.log(`${p.name} — ${p.description} ${dim(`(${n} tools)`)}`);
          }
          console.log(dim(`Total: ${plugins.length} plugins, ${total} tools`));
        } catch (e) {
          console.log(red(`Error: ${e.message}`));
        }
      } else if (input.startsWith('/sessions') && connection) {
        console.log(dim('Connected-provider mode uses separate ephemeral chat history. Exit to change accounts.'));
      } else if (input.startsWith('/sessions')) {
        const parts = input.split(/\s+/);
        const arg = parts[1];
        const files = listSessionFiles();
        if (!files.length) {
          console.log(dim('No saved sessions.'));
        } else if (arg === 'del' && /^\d+$/.test(parts[2] ?? '')) {
          const f = files[Number(parts[2]) - 1];
          if (!f) console.log(red('Invalid session number.'));
          else {
            const wasCurrent = f.path === sessionFile;
            let deletedOk = false;
            try {
              // Synchronous unlink: an await here would suspend the command and let a
              // following piped line (or EOF → exit) run first, silently dropping it.
              unlinkSync(f.path);
              deletedOk = true;
            } catch (e) {
              console.log(red(`⚠ could not delete session file: ${trunc(e.message, 140)}`));
            }
            if (wasCurrent && deletedOk) {
              latestResearch = null;
              messages.length = 0;
              messages.push({ role: 'system', content: buildSystemPrompt(cfg, loadedSkills) });
              sessionFile = null;
              sessionTitle = 'default'; // don't carry the deleted title into the fresh default session
            }
            console.log(deletedOk ? dim(`Session deleted: ${f.title}${wasCurrent ? ' (it was the current session; started fresh)' : ''}`) : red(`Session file NOT deleted: ${f.title}`));
          }
        } else if (arg === 'ren' && /^\d+$/.test(parts[2] ?? '')) {
          const f = files[Number(parts[2]) - 1];
          const newTitle = parts.slice(3).join(' ').trim();
          if (!f) console.log(red('Invalid session number.'));
          else if (!newTitle) console.log(red('Usage: /sessions ren <no> <new title>'));
          else {
            const d = JSON.parse(readFileSync(f.path, 'utf8'));
            d.title = newTitle;
            writeFileSafeSync(f.path, JSON.stringify(d));
            if (f.path === sessionFile) sessionTitle = newTitle;
            console.log(dim(`Renamed: ${newTitle}`));
          }
        } else if (arg && /^\d+$/.test(arg)) {
          const f = files[Number(arg) - 1];
          if (!f) {
            console.log(red('Invalid session number.'));
          } else {
            const d = JSON.parse(readFileSync(f.path, 'utf8'));
            sessionFile = f.path;
            sessionTitle = d.title ?? 'default';
            latestResearch = null;
            messages.length = 0;
            messages.push(...(Array.isArray(d.messages) ? d.messages : []));
            loadedMsgs = messages.length;
            saveHistory();
            console.log(dim(`Switched to session: ${sessionTitle} (${messages.length - 1} messages)`));
          }
        } else {
          console.log(bold('Sessions — /sessions <no> (switch) · /sessions del <no> (delete) · /sessions ren <no> <title>'));
          files.forEach((f, i) => {
            const count = Math.max(0, (f.messageCount ?? 0) - 1);
            console.log(`  ${i + 1}. ${f.title} ${dim(`${count} messages · ${f.date}`)}${f.path === sessionFile ? cyan(' ← current') : ''}`);
          });
        }
      } else if (input === '/skills') {
        // The busy guard at the top of this handler already rejected concurrent
        // commands, so this branch always runs with busy === false.
        busy = true;
        try {
          const sources = cfg.skills?.sources ?? [];
          if (!sources.length) {
            console.log(dim('No skills loaded — add one with /skills add github:user/repo[/sub/path]'));
          } else {
            console.log(dim('Loading skills…'));
            for (const source of sources) {
              try {
                const sk = await fetchSkill(source);
                console.log(`${cyan(sk.name)} ${dim(`(${source})`)}\n  ${trunc(sk.description || sk.body, 160)}`);
              } catch (e) {
                console.log(red(`✕ ${source}: ${trunc(e.message, 140)}`));
              }
            }
          }
        } finally {
          busy = false;
        }
      } else if (input === '/skills add') {
        console.log(red('Usage: /skills add github:user/repo[/sub/path]'));
      } else if (input.startsWith('/skills add ')) {
        // A set busy flag waits for an in-flight command instead of silently dropping
        // this one when /exit (or EOF) arrives early; the top-of-handler guard has
        // already ruled out concurrency, so busy is false here.
        const source = input.slice('/skills add '.length).trim();
        busy = true;
        // fetchSkill takes no signal (it sets its own 20 s fetch timeout), so race it
        // against a hard 20 s timer to guarantee this command always terminates.
        let timer;
        try {
          console.log(dim(`Adding skill ${source}…`));
          const sk = await Promise.race([
            fetchSkill(source),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('timed out after 20 s — the skill source did not answer')), 20_000);
            }),
          ]);
          cfg.skills = cfg.skills ?? { sources: [] };
          if (!cfg.skills.sources.includes(source)) cfg.skills.sources.push(source);
          const cfile = path.join(cfg.agent.workspaceRoot, 'sci-agent.config.json');
          persistSkillSources(cfile, cfg.skills.sources);
          loadedSkills.push(sk);
          refreshSystemPrompt();
          console.log(`${cyan('✓ Skill added')}: ${sk.name} ${dim(`(${source})`)}`);
        } catch (e) {
          console.log(red(`✕ ${source}: ${trunc(e.message, 140)}`));
        } finally {
          clearTimeout(timer);
          busy = false;
        }
      } else if (input === '/save') {
        const lines = ['# Sci-Agent Chat', '', new Date().toLocaleString('en-US'), ''];
        for (const m of messages) {
          if (m.role === 'user') lines.push(`## User\n\n${m.content}\n`);
          else if (m.role === 'assistant') {
            if (m.tool_calls?.length) {
              for (const tc of m.tool_calls) lines.push(`**→ tool:** ${tc.function?.name} \`${tc.function?.arguments}\`\n`);
            }
            if (m.content) lines.push(`**Sci-Agent**\n\n${m.content}\n`);
          } else if (m.role === 'tool') {
            lines.push(`> result: ${String(m.content).slice(0, 400)}\n`);
          }
        }
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        const out = path.join(cfg.agent.workspaceRoot, `sciagent-chat-${stamp}.md`);
        writeFileSafeSync(out, lines.join('\n'));
        console.log(dim(`Saved: ${out}`));
      } else if (input === '/test') {
        // /test calls the model, so busy stays set while it runs and an early /exit
        // (or EOF) waits for its result; the top-of-handler guard already ruled out
        // concurrency, so busy is false here.
        busy = true;
        const t0 = Date.now();
        const signal = AbortSignal.timeout(15_000);
        try {
          console.log(dim('Testing model connection…'));
          const provider = providerForTurn();
          const out = await provider.chat({ messages: [{ role: 'user', content: 'Reply with only "ok".' }], signal });
          console.log(`${cyan('✓ connection ok')} (${Date.now() - t0} ms) — sample response: ${trunc(out.content, 40)}`);
        } catch (e) {
          console.log(
            red(
              signal.aborted || e?.name === 'AbortError' || e?.name === 'TimeoutError'
                ? `✕ failed (${Date.now() - t0} ms): timed out after 15 s — the model server did not answer`
                : `✕ failed (${Date.now() - t0} ms): ${trunc(e?.message, 200)}`,
            ),
          );
        } finally {
          busy = false;
        }
      } else if (input === '/clear') {
        latestResearch = null;
        messages.splice(1);
        console.log(connection || saveHistory() ? dim('Chat cleared (history file was also reset).') : red('Chat cleared locally, but the history file could NOT be reset — see warning above.'));
      } else {
        // busy locks tasks that call the model so /exit (or EOF) waits for the answer;
        // menu commands above never set it and the top-of-handler guard has already
        // ruled out concurrency, so busy is false here.
        busy = true;
        try {
          await handle(input);
        } finally {
          busy = false;
        }
      }
    } catch (e) {
      console.log(red(`Error: ${e.message}`));
    } finally {
      if (input !== '/exit' && !rl.closed) rl.prompt();
    }
  });
  let resolveClosed;
  const closed = new Promise(resolve=>{resolveClosed=resolve;});
  rl.on('close', () => {
    // Don't exit immediately while something is running (e.g. a /skills network request); wait for it to finish
    const wait = () => {
      if (busy) {
        setTimeout(wait, 200);
        return;
      }
      console.log(dim('Bye.'));
      if(connection)resolveClosed();else process.exit(0);
    };
    wait();
  });
  if(connection)await closed;
}
