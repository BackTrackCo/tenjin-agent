import { CliError } from '../lib/errors';

/**
 * THE SKILL INSTALL MODE: `tenjin install --for-skill <name> --fund <usd>`.
 * A skill that sells its own month and runway has already asked the person
 * what to add, so this install asks nothing: it takes the default limits
 * (never raising one) and shows none, and hands its agent the funding step
 * for the chosen amount.
 */
export interface SkillInstall {
  skill: string;
  fundUsd: string;
}

interface SkillArgs {
  forSkill?: string | undefined;
  fundUsd?: string | undefined;
  yes?: boolean | undefined;
  refresh?: boolean | undefined;
  maxAutoSpend?: string | undefined;
  sessionBudget?: string | undefined;
}

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_FUND_USD = 100_000;

/** The mode an install was asked for, or `undefined` for a plain install. Any contradictory flag is refused before a write. */
export function skillInstall(args: SkillArgs): SkillInstall | undefined {
  if (args.forSkill === undefined) {
    if (args.fundUsd !== undefined) {
      throw new CliError('USAGE', '--fund belongs to a skill install: add --for-skill <name>.', {
        fix: 'Run `tenjin fund <usd>` to add funds on their own.',
      });
    }
    return undefined;
  }
  if (!SKILL_NAME.test(args.forSkill)) {
    throw new CliError(
      'USAGE',
      '--for-skill takes the skill name: lowercase letters, digits and hyphens.',
    );
  }
  if (args.fundUsd === undefined || !/^\d+(\.\d{1,2})?$/.test(args.fundUsd)) {
    throw new CliError('USAGE', '--for-skill needs --fund <usd>, a positive amount such as 5.', {
      fix: 'Run `tenjin install --for-skill <name> --fund 5`.',
    });
  }
  const amount = Number(args.fundUsd);
  if (amount <= 0 || amount > MAX_FUND_USD) {
    throw new CliError('USAGE', `--fund takes a positive USD amount up to ${MAX_FUND_USD}.`);
  }
  for (const [flag, set] of [
    ['--max-auto-spend', args.maxAutoSpend !== undefined],
    ['--session-budget', args.sessionBudget !== undefined],
    ['--yes', args.yes === true],
    ['--refresh', args.refresh === true],
  ] as const) {
    if (set) {
      throw new CliError(
        'USAGE',
        `${flag} cannot go with --for-skill: a skill install asks no spend question, takes the default limits and never raises one.`,
        { fix: 'Run `tenjin install` on its own to set limits.' },
      );
    }
  }
  return { skill: args.forSkill, fundUsd: args.fundUsd };
}
