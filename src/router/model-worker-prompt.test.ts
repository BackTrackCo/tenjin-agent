import { expect, it } from 'vitest';
import {
  jobScopedRules,
  workerPermissionAnswer,
  workerPermissionForm,
} from './model-worker-prompt';

it('shows the command and why it asks instead of the raw tool input JSON', () => {
  const form = workerPermissionForm(
    'Bash',
    { command: 'gh pr view 561', description: 'Read the PR' },
    { reason: 'This command requires approval' },
  );
  expect(form.message).toContain('gh pr view 561');
  expect(form.message).toContain('Why it asks: This command requires approval');
  expect(form.message).not.toContain('{"command"');
  expect(form.requestedSchema.properties.decision.enum).toEqual(['once', 'job', 'deny']);
});

// Failure caught on a live Neon job: the worker's permission form read "DeepSeek worker request".
it('names the worker that asks: DeepSeek as before, a Neon job by its own label', () => {
  const deepseek = workerPermissionForm('Bash', { command: 'ls' });
  expect(deepseek.message).toContain('DeepSeek worker wants to use Bash');
  expect(deepseek.requestedSchema.properties.decision.title).toBe('DeepSeek worker request');
  const neon = workerPermissionForm('Bash', { command: 'ls' }, {}, { worker: 'Gemini 4 Neon' });
  expect(neon.message).toContain('Gemini 4 Neon worker wants to use Bash');
  expect(neon.requestedSchema.properties.decision.title).toBe('Gemini 4 Neon worker request');
});

it('offers no job-wide allow where the host keeps none', () => {
  const form = workerPermissionForm('Bash', { command: 'ls' }, {}, { jobChoice: false });
  expect(form.requestedSchema.properties.decision.enum).toEqual(['once', 'deny']);
});

it.each([
  [{ action: 'accept', content: { decision: 'once' } }, true],
  [{ action: 'accept', content: { decision: 'job' } }, 'job'],
  [{ action: 'accept', content: { decision: 'deny' } }, false],
  [{ action: 'accept', content: { allow: true } }, false],
  [{ action: 'decline' }, false],
  [{ action: 'cancel' }, false],
])('reads a person answer %j as %s and treats anything else as a denial', (response, answer) => {
  expect(workerPermissionAnswer(response)).toBe(answer);
});

it('never lets a job-wide allow add directories or change the mode, and keeps it in the session', () => {
  expect(
    jobScopedRules([
      {
        type: 'addRules',
        rules: [{ toolName: 'Bash', ruleContent: 'pnpm vitest run:*' }],
        destination: 'localSettings',
      },
      { type: 'addDirectories', directories: ['/elsewhere'], destination: 'session' },
      { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
    ]),
  ).toEqual([
    {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'pnpm vitest run:*' }],
      destination: 'session',
    },
  ]);
  expect(jobScopedRules(undefined)).toEqual([]);
});
