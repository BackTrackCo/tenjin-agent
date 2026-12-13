// Flags a PR description that outgrew .github/PULL_REQUEST_TEMPLATE.md. pr-body.yml
// passes the body in PR_BODY. A warning check: it is not in the required checks.
import { appendFileSync } from 'node:fs';

const MAX_WORDS = 500;
const MAX_SENTENCES = 2;
const MAX_TEST_FILES = 2;

let body = (process.env.PR_BODY ?? '').replace(/\r\n/g, '\n');
const greptile = body.indexOf('<!-- greptile_comment -->');
if (greptile >= 0) body = body.slice(0, greptile);
// Blacksmith appends this block to the body; it is not the author's text.
body = body
  .replace(/<!-- codesmith:footer -->[\s\S]*?<!-- \/codesmith:footer -->/g, '')
  .replace(/<!--[\s\S]*?-->/g, '')
  .replace(/^.*Generated with \[Claude Code\].*$/gm, '');

// Table pipes and rules are not words.
const words = (text) => text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
const summary = (body.match(/^##\s+Summary\b.*\n([\s\S]*?)(?=^## |(?![\s\S]))/m)?.[1] ?? '')
  .replace(/^\s*(?:Closes|Fixes|Refs|Part of)\b.*$/gim, '')
  .replace(/`[^`]*`/g, 'code')
  .replace(/\b(?:e\.g|i\.e|vs|cf)\./gi, 'abbr');
// A list item counts as a sentence even without a full stop.
const sentences = summary
  .split(/(?<=[.!?])\s+|\n\s*(?:[-*+]|\d+\.)\s+/)
  .filter((s) => words(s) > 2).length;
const tests = [...new Set(body.match(/[\w./-]+\.test\.(?:tsx|ts|mjs)\b/g) ?? [])];

const total = words(body);
const problems = [];
if (total > MAX_WORDS) {
  problems.push(
    `The description has ${total} words. The limit is ${MAX_WORDS}. Cut ${total - MAX_WORDS} or more: delete restated plan text, review-round history and check lists. Do not move them to another section.`,
  );
}
if (sentences > MAX_SENTENCES) {
  problems.push(
    `The Summary has ${sentences} sentences. The limit is ${MAX_SENTENCES}. Keep what the PR does and why, and delete the rest.`,
  );
}
if (tests.length > MAX_TEST_FILES) {
  problems.push(
    `The description names ${tests.length} test files (${tests.join(', ')}). Delete the list: CI shows the test results.`,
  );
}

for (const problem of problems) console.log(`::error title=PR description::${problem}`);
if (problems.length && process.env.GITHUB_STEP_SUMMARY) {
  const lines = problems.map((problem) => `- ${problem}`).join('\n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## PR description\n\n${lines}\n`);
}
console.log(
  `PR description: ${total} words, ${sentences} Summary sentences, ${tests.length} test files.`,
);
process.exitCode = problems.length ? 1 : 0;
