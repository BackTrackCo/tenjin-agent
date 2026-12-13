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
  it('flags a long Summary, file names, routine checks and a runaway body', () => {
    const result = check(
      [
        '## Summary',
        'This PR adds a check. It also rewrites the template. It touches two repos.',
        'It edits `lib/x402-router/catalog.ts` and scripts/check-pr-body.mjs.',
        '## What I checked',
        '- `pnpm test` and typecheck pass. 20 tests passed.',
        filler(1100),
      ].join('\n\n'),
    );

    expect(result.status).toBe(1);
    expect(result.errors).toHaveLength(4);
    expect(result.summary.split('\n').filter((line) => line.startsWith('- '))).toHaveLength(4);
  });

  it('passes a 750-word body with a list of fixes and a real-world check, ignoring bot text', () => {
    const fixes = Array.from({ length: 8 }, (_, i) => `- Fixes wrong balance text in case ${i}.`);
    const body = fillTemplate(
      [
        'Fixes eight balance messages, e.g. after a refund, and upgrades prettier. See the [guide](https://github.com/o/r/blob/main/docs/guide.md).',
        'Users saw a stale balance.',
        ...fixes,
      ].join('\n'),
      `- ${filler(600)}`,
    ).replace(
      '## What I checked\n',
      '## What I checked\n\nInstalled the CLI branch in a temp folder with Node.js 24 and paid one live call.\n',
    );
    const result = check(
      `${body}\n\n<!-- codesmith:footer -->\n---\n<sup>${filler(1100)}</sup>\n<!-- /codesmith:footer -->\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\n<!-- greptile_comment -->\n${filler(1100)}`,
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
