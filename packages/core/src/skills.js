// Load agent skills (SKILL.md) from GitHub and append them to the system prompt.
// Source format: "github:owner/repository[/subdirectory]"

// Trailing slashes are removed with an index scan instead of `/\/+$/`: that unanchored
// repetition makes the engine retry every start position, which is quadratic on long
// runs of slashes (js/polynomial-redos).
const stripTrailingSlashes = (s) => {
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end -= 1;
  return s.slice(0, end);
};

export function parseSkillMd(text, source) {
  const m = String(text).match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    // `\s*` and `.+` both consumed whitespace, so the engine retried every split of a
    // whitespace run (js/polynomial-redos). The value now starts with a non-whitespace
    // character; a whitespace-only value still matches through the single non-line-
    // terminator whitespace alternative, so the trimmed value is unchanged.
    const kv = line.match(/^([\w-]+):\s*([^\s].*|[^\S\n\r\u2028\u2029])$/);
    if (kv) {
      const key = kv[1].toLowerCase();
      if (Object.hasOwn(meta, key)) throw new Error(`Duplicate frontmatter key: ${key}`);
      meta[key] = kv[2].trim();
    }
  }
  const body = m[2].trim();
  if (!meta.name) return null;
  return { source, name: meta.name, description: meta.description ?? '', body };
}

export function githubSkillUrl(source) {
  const s = stripTrailingSlashes(source.replace(/^github:/, ''));
  const [owner, repo, ...rest] = s.split('/');
  const segment = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
  if (!owner || !repo || !segment.test(owner) || !segment.test(repo)) throw new Error('github:user/repo expected');
  for (const part of rest) {
    if (!segment.test(part)) throw new Error('github:user/repo expected');
  }
  const sub = rest.length ? rest.join('/') + '/' : '';
  return `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${sub}SKILL.md`;
}

export async function fetchSkill(source, fetchImpl = fetch) {
  if (!source.startsWith('github:')) throw new Error(`Invalid skill source: ${source} ("github:user/repo" expected)`);
  const res = await fetchImpl(githubSkillUrl(source), { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Could not fetch SKILL.md (${res.status}): ${githubSkillUrl(source)}`);
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > 2_000_000) throw new Error('SKILL.md too large to fetch safely');
  const reader = res.body?.getReader?.();
  let text;
  if (reader) {
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > 2_000_000) throw new Error('SKILL.md too large to fetch safely');
      chunks.push(value);
    }
    text = new TextDecoder().decode(Buffer.concat(chunks.map((c) => Buffer.from(c))));
  } else {
    text = await res.text();
    if (text.length > 2_000_000) throw new Error('SKILL.md too large to fetch safely');
  }
  const parsed = parseSkillMd(text, source);
  if (!parsed) throw new Error('Could not parse SKILL.md (missing name field)');
  return parsed;
}

/** Convert loaded skills to prompt text, truncating bodies to preserve context. */
export function skillsSystemText(skills, cap = 6000) {
  if (!skills?.length) return '';
  return skills
    .map((s) => `# Skill: ${s.name}${s.description ? `\n${s.description}` : ''}\n\n${String(s.body ?? '').slice(0, cap)}`)
    .join('\n\n');
}
