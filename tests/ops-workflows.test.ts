import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const directory = join('.github', 'workflows');
const workflows = readdirSync(directory).filter((file) => /\.ya?ml$/.test(file))
  .map((file) => ({ file, text: readFileSync(join(directory, file), 'utf8').replace(/\r\n/g, '\n') }));

describe('GitHub Actions workflows', () => {
  it('finds the workflows', () => {
    expect(workflows.map(({ file }) => file)).toEqual(expect.arrayContaining(['ci.yml', 'offsite-backup.yml', 'restore-rehearsal.yml']));
  });

  it.each(workflows)('$file pins every action to a full commit SHA', ({ text }) => {
    // The backup job uses no actions at all: its ciphertext never touches an artifact.
    const uses = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map((match) => match[1]!);
    for (const action of uses) expect(action, action).toMatch(/^[\w.-]+\/[\w.\/-]+@[0-9a-f]{40}$/);
  });

  it.each(workflows)('$file declares least-privilege permissions and no untrusted triggers', ({ text }) => {
    expect(text).toMatch(/^permissions:\n(?: {2}\w+: (?:read|none)\n)+/m);
    expect(text).not.toMatch(/^\s+[\w-]+: write\s*$/m);
    expect(text).not.toContain('pull_request_target');
    expect(text).not.toContain('workflow_run');
  });

  it('never uploads the encrypted backup as a workflow artifact of this public repository', () => {
    const backup = workflows.find(({ file }) => file === 'offsite-backup.yml')!.text;
    expect(backup).not.toContain('upload-artifact');
    expect(backup).toContain('dealio-backups.git');
    expect(backup).not.toContain('vars.');
  });

  it.each(workflows)('$file never expands event data or secrets inside a shell script', ({ text }) => {
    // Expressions are passed through env: and quoted in the script instead.
    const scripts = [...text.matchAll(/^(\s*)(?:-\s*)?run: (\|\n(?:\1\s+.*\n|\n)*|.*)/gm)].map((match) => match[2]!);
    for (const script of scripts) expect(script, script).not.toContain('${{');
  });

  it.each(workflows)('$file does not leave the job token in the checkout or run unbounded', ({ text }) => {
    for (const checkout of text.matchAll(/uses: actions\/checkout@\S+.*\n((?:\s+.*\n)*)/g)) {
      expect(checkout[1]).toContain('persist-credentials: false');
    }
    expect(text).toMatch(/timeout-minutes: \d+/);
  });

  it('audits dependencies on a schedule without blocking pull requests', () => {
    const audit = workflows.find(({ file }) => file === 'dependency-audit.yml')!.text;
    expect(audit).toMatch(/^ {2}schedule:\n {4}- cron: /m);
    expect(audit).not.toMatch(/^ {2}(?:push|pull_request):/m);
    expect(audit).toMatch(/run: npm audit --package-lock-only$/m);
    expect(audit).not.toContain('continue-on-error');
  });
});
