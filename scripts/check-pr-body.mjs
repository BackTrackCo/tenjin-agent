// Flags a PR description that does not do its job: a one-minute read of what changes for
// users and agents. pr-body.yml passes the body in PR_BODY. A warning check: it is not in the
// required checks.
import { appendFileSync } from 'node:fs';

// A backstop for runaway bodies (review-round history, pasted plans), not a target.
const MAX_WORDS = 1000;
const MAX_SENTENCES = 2;

let body = (process.env.PR_BODY ?? '').replace(/\r\n/g, '\n');
const greptile = body.indexOf('<!-- greptile_comment -->');
if (greptile >= 0) body = body.slice(0, greptile);
// Bots append these blocks to the body; they are not the author's text.
body = body
  .replace(/<!-- codesmith:footer -->[\s\S]*?<!-- \/codesmith:footer -->/g, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/^.*Generated with \[Claude Code\].*$/gm, '');

const section = (name) =>
  body.match(new RegExp(`^##\\s+${name}\\b.*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, 'im'))?.[1] ??
  '';
// Table pipes and rules are not words.
const words = (text) => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

// Prose sentences only: a list of fixes under the Summary is fine.
const summaryProse = section('Summary')
  .split('\n')
  .filter((line) => !/^\s*(?:[-*+]|\d+\.)\s/.test(line))
  .filter((line) => !/^\s*(?:Closes|Fixes|Refs|Part of)\b/i.test(line))
  .join(' ')
  .replace(/`[^`]*`/g, 'code')
  .replace(/\b(?:e\.g|i\.e|vs|cf|etc)\./gi, 'abbr');
const sentences = summaryProse.split(/(?<=[.!?])\s+/).filter((s) => words(s) > 2).length;

// A path with a folder, or a file name in backticks. Links are not file names.
const prose = body.replace(/^```[\s\S]*?^```/gm, '').replace(/\]\([^)]*\)|https?:\/\/\S+/g, '');
const fileRe =
  /(?:[\w.-]+\/)+[\w.-]+\.(?:[cm]?[jt]sx?|json|ya?ml|sql|md|sh|py|css)\b|`[\w./-]+\.(?:[cm]?[jt]sx?|json|ya?ml|sql|md|sh|py|css)`/g;
const files = [...new Set(prose.match(fileRe) ?? [])];

// CI already shows these. A result report is flagged anywhere; a bare tool name only under
// "What I checked", so a PR can still say it changes a tool or a test command.
const resultRe =
  /\b(?:(?:unit|integration|e2e) tests? (?:pass(?:es|ed)?|green)|tests? (?:pass(?:es|ed)?|green)|\d+ (?:tests? )?passed|lint(?:ing)? (?:pass(?:es|ed)?|clean)|CI (?:is )?(?:green|pass(?:es|ed)?))\b/gi;
const toolRe =
  /\b(?:vitest|jest|tsc|typecheck|eslint|prettier|pnpm (?:test|lint|typecheck|build)|(?:unit|integration|e2e) tests?)\b/gi;
const routine = [
  ...new Set(
    [...(prose.match(resultRe) ?? []), ...(section('What I checked').match(toolRe) ?? [])].map(
      (m) => m.toLowerCase(),
    ),
  ),
];

const total = words(body);
const problems = [];
if (sentences > MAX_SENTENCES) {
  problems.push(
    `The Summary has ${sentences} sentences of prose. Keep it to ${MAX_SENTENCES}: what the PR does and why. A list of fixes can follow as short bullets.`,
  );
}
if (files.length) {
  problems.push(
    `The description names files (${files.slice(0, 5).join(', ')}). Say what changes for users and agents instead. The diff shows the files.`,
  );
}
if (routine.length) {
  problems.push(
    `The description reports routine checks (${routine.join(', ')}). Delete them: CI shows them. Keep only a real-world check that matters, such as a live payment or a preview.`,
  );
}
if (total > MAX_WORDS) {
  problems.push(
    `The description has ${total} words. Delete restated plans, implementation detail and review-round history until it is under ${MAX_WORDS}.`,
  );
}

for (const problem of problems) console.log(`::error title=PR description::${problem}`);
if (problems.length && process.env.GITHUB_STEP_SUMMARY) {
  const lines = problems.map((problem) => `- ${problem}`).join('\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## PR description\n\n${lines}\n`);
}
console.log(
  `PR description: ${total} words, ${sentences} Summary sentences, ${files.length} file names, ${routine.length} routine checks.`,
);
process.exitCode = problems.length ? 1 : 0;
