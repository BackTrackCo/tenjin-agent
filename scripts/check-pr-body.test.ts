import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('./check-pr-body.mjs', import.meta.url));
const template = readFileSync(
  fileURLToPath(new URL('../.github/PULL_REQUEST_TEMPLATE.md', import.meta.url)),
  'utf8',
);
const dir = mkdtempSync(path.join(tmpdir(), 'pr-body-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let runs = 0;
function check(body: string) {
  const summaryFile = path.join(dir, `summary-${runs++}.md`);
  const run = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, PR_BODY: body, GITHUB_STEP_SUMMARY: summaryFile },
  });
  return {
    status: run.status,
    errors: run.stdout.split('\n').filter((line) => line.startsWith('::error')),
    summary: existsSync(summaryFile) ? readFileSync(summaryFile, 'utf8') : '',
  };
}

const filler = (count: number) => Array.from({ length: count }, (_, i) => `word${i}`).join(' ');
const fillTemplate = (summary: string, pros: string) =>
  template
    .replace('## Summary\n', `## Summary\n\n${summary}\n`)
    .replace('## Pros and cons\n', `## Pros and cons\n\n${pros}\n`);

describe('check-pr-body', () => {
  it('flags a long body, a long Summary and a list of test files', () => {
    const result = check(
      [
        '## Summary',
        'This PR adds a check. It also rewrites the template. It touches two repos. It changes the loop.',
        '## What I checked',
        '- scripts/a.test.ts, scripts/b.test.ts and components/c.test.tsx pass.',
        filler(600),
      ].join('\n\n'),
    );

    expect(result.status).toBe(1);
    expect(result.errors).toHaveLength(3);
    expect(result.summary.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(3);
  });

  it('passes a two-sentence body and ignores template comments and bot text', () => {
    const body = fillTemplate(
      'CI flags a PR description that outgrows the template, e.g. a long Summary. Agents see what to cut before review starts.',
      `- ${filler(100)}`,
    );
    const result = check(
      `${body}\n\n<!-- codesmith:footer -->\n---\n<sup>${filler(600)}</sup>\n<!-- /codesmith:footer -->\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n<!-- greptile_comment -->\n${filler(600)}`,
    );

    expect(result).toEqual({ status: 0, errors: [], summary: '' });
  });

  it('does not count a Closes line as a Summary sentence', () => {
    const body = fillTemplate(
      'Closes #101, #102 and #103.\nThis adds a check for long PR descriptions. It runs on every PR.',
      '- It is a warning, not a required check.',
    );

    expect(check(body).status).toBe(0);
  });
});
