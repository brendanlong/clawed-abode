import { describe, it, expect } from 'vitest';
import {
  OutputTail,
  isShellCommandDraft,
  formatShellCommandPrompt,
  parseShellCommand,
  parseShellCommandPrompt,
} from './shell-command';

describe('isShellCommandDraft', () => {
  it('switches to shell mode as soon as a leading ! is typed', () => {
    expect(isShellCommandDraft('!')).toBe(true);
    expect(isShellCommandDraft(' !ls')).toBe(false);
    expect(isShellCommandDraft('ls !')).toBe(false);
    expect(isShellCommandDraft('')).toBe(false);
  });
});

describe('parseShellCommand', () => {
  it('returns the command after a leading !', () => {
    expect(parseShellCommand('!uv run python build.py')).toBe('uv run python build.py');
    expect(parseShellCommand('! ls -la\n')).toBe('ls -la');
    expect(parseShellCommand(' !ls')).toBeNull();
  });

  it('ignores prompts that are not commands', () => {
    expect(parseShellCommand('run ls please')).toBeNull();
    expect(parseShellCommand('wow!')).toBeNull();
    expect(parseShellCommand('!')).toBeNull();
    expect(parseShellCommand('!   ')).toBeNull();
  });
});

describe('formatShellCommandPrompt / parseShellCommandPrompt', () => {
  it('round-trips a successful command', () => {
    const result = { command: 'echo hi', stdout: 'hi\n', stderr: '', exitCode: 0 };
    const prompt = formatShellCommandPrompt(result);
    expect(prompt).toContain('<bash-input>echo hi</bash-input>');
    expect(parseShellCommandPrompt(prompt)).toEqual(result);
  });

  it('round-trips a failed or killed command with multi-line output', () => {
    const failed = { command: 'make', stdout: 'a\nb\n', stderr: 'error: x\n', exitCode: 2 };
    expect(parseShellCommandPrompt(formatShellCommandPrompt(failed))).toEqual(failed);
    const killed = { command: 'sleep 99', stdout: '', stderr: '[interrupted]', exitCode: null };
    expect(parseShellCommandPrompt(formatShellCommandPrompt(killed))).toEqual(killed);
  });

  it('does not treat ordinary prompts as commands', () => {
    expect(parseShellCommandPrompt('please run <bash-input>ls</bash-input>')).toBeNull();
  });
});

describe('OutputTail', () => {
  it('keeps everything under the limit', () => {
    const tail = new OutputTail(10);
    tail.append('abc');
    tail.append('def');
    expect(tail.toString()).toBe('abcdef');
  });

  it('keeps the last characters and says how many were dropped', () => {
    const tail = new OutputTail(4);
    tail.append('abcdef');
    tail.append('gh');
    expect(tail.toString()).toBe('[4 earlier characters omitted]\nefgh');
  });
});
