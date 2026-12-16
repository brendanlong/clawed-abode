import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestDb, teardownTestDb, testPrisma, clearTestDb } from '@/test/setup-test-db';
import { createNoRepoSession, createTestSession } from '@/test/fixtures';
import { INLINE_TOOL_RESULT_MAX_CHARS, summarizeToolResult } from '@/lib/tool-result';

// Mock the runner's live-query entry points (no real SDK)
const mockSendUserMessage = vi.hoisted(() => vi.fn());
const mockRunUserShellCommand = vi.hoisted(() => vi.fn());
const mockInterruptClaude = vi.hoisted(() => vi.fn());
const mockIsClaudeRunning = vi.hoisted(() => vi.fn());
const mockMarkLastMessageAsInterrupted = vi.hoisted(() => vi.fn());

vi.mock('../services/claude-runner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/claude-runner')>();
  return {
    ...actual,
    sendUserMessage: mockSendUserMessage,
    runUserShellCommand: mockRunUserShellCommand,
    interruptClaude: mockInterruptClaude,
    isClaudeRunning: mockIsClaudeRunning,
  };
});

// Use real token estimation (pure function)
vi.mock('../services/message-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/message-store')>();
  return { ...actual, markLastMessageAsInterrupted: mockMarkLastMessageAsInterrupted };
});

// vi.mock('@/lib/token-estimation') - not mocked

// Mock worktree-manager
vi.mock('../services/worktree-manager', () => ({
  getSessionWorkingDir: vi.fn((sessionId: string, repoFullName: string | null) =>
    repoFullName
      ? `/worktrees/${sessionId}/${repoFullName.split('/')[1]}`
      : `/worktrees/${sessionId}`
  ),
  getSessionWorkspacePath: vi.fn((sessionId: string) => `/worktrees/${sessionId}`),
}));

// Mock uploads service (filesystem-backed). Its real behavior — storing files,
// sanitizing names, resolving/dropping stored names — is covered by
// uploads.integration.test.ts and the /api/upload route test.
const mockResolveUploadPaths = vi.hoisted(() => vi.fn());
vi.mock('../services/uploads', () => ({
  resolveUploadPaths: mockResolveUploadPaths,
}));

// Mock settings-merger
vi.mock('../services/settings-merger', () => ({
  loadMergedSessionSettings: vi.fn().mockResolvedValue({
    systemPrompt: 'test prompt',
    envVars: [],
    mcpServers: [],
    claudeModel: null,
    claudeApiKey: null,
  }),
}));

vi.mock('@/lib/logger', async () => (await import('@/test/mock-logger')).mockLoggerModule());

// These will be set in beforeAll after the test DB is set up
let claudeRouter: Awaited<typeof import('./claude')>['claudeRouter'];
let router: Awaited<typeof import('../trpc')>['router'];

const createCaller = (sessionId: string | null) => {
  const testRouter = router({
    claude: claudeRouter,
  });
  return testRouter.createCaller({ sessionId });
};

describe('claudeRouter integration', () => {
  beforeAll(async () => {
    // Set up the test database BEFORE importing the router
    await setupTestDb();

    // Now dynamically import the router (which imports prisma)
    const claudeModule = await import('./claude');
    const trpcModule = await import('../trpc');
    claudeRouter = claudeModule.claudeRouter;
    router = trpcModule.router;
  });

  afterAll(async () => {
    await teardownTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    vi.clearAllMocks();
  });

  describe('send', () => {
    it('should send a prompt to Claude for a running session', async () => {
      const session = await createTestSession({
        name: 'Test Session',
      });

      mockIsClaudeRunning.mockReturnValue(false);
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      await caller.claude.send({
        sessionId: session.id,
        prompt: 'Hello, Claude!',
      });
      expect(mockSendUserMessage).toHaveBeenCalledWith(session.id, 'Hello, Claude!', [], {
        listening: false,
      });
    });

    it('passes attachment stored names through to sendUserMessage', async () => {
      const session = await createNoRepoSession({ name: 'Attach Session', status: 'running' });

      mockIsClaudeRunning.mockReturnValue(false);
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      await caller.claude.send({
        sessionId: session.id,
        prompt: 'look',
        attachments: ['aaaa1111-a.md', 'bbbb2222-b.png'],
      });
      // Path resolution moved into the runner (lazy, at persist/flush time); the
      // router just forwards the stored names.
      expect(mockResolveUploadPaths).not.toHaveBeenCalled();
      expect(mockSendUserMessage).toHaveBeenCalledWith(
        session.id,
        'look',
        ['aaaa1111-a.md', 'bbbb2222-b.png'],
        { listening: false }
      );
    });

    it('passes an empty attachment list when none are provided', async () => {
      const session = await createNoRepoSession({ name: 'No Attach', status: 'running' });

      mockIsClaudeRunning.mockReturnValue(false);
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      await caller.claude.send({ sessionId: session.id, prompt: 'hi' });

      expect(mockSendUserMessage).toHaveBeenCalledWith(session.id, 'hi', [], { listening: false });
    });

    it('allows a send with attachments and no prompt text', async () => {
      const session = await createNoRepoSession({ name: 'Attach Only', status: 'running' });

      mockIsClaudeRunning.mockReturnValue(false);
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      await caller.claude.send({
        sessionId: session.id,
        prompt: '',
        attachments: ['aaaa1111-a.md'],
      });
      expect(mockSendUserMessage).toHaveBeenCalledWith(session.id, '', ['aaaa1111-a.md'], {
        listening: false,
      });
    });

    it('rejects an empty prompt with no attachments', async () => {
      const session = await createNoRepoSession({ name: 'Empty', status: 'running' });
      const caller = createCaller('auth-session-id');
      await expect(caller.claude.send({ sessionId: session.id, prompt: '   ' })).rejects.toThrow();
    });

    it('accepts a send while Claude is running (it interleaves into the turn)', async () => {
      const session = await createTestSession({
        name: 'Running Session',
      });

      // A turn being active never blocks a send — sendUserMessage pushes it into
      // the SDK immediately and the CLI folds it into the running turn.
      mockIsClaudeRunning.mockReturnValue(true);
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');

      await caller.claude.send({
        sessionId: session.id,
        prompt: 'Hello!',
      });
      expect(mockSendUserMessage).toHaveBeenCalledWith(session.id, 'Hello!', [], {
        listening: false,
      });
    });

    it('forwards that the user is listening', async () => {
      const session = await createNoRepoSession({ name: 'Listening', status: 'running' });
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      await caller.claude.send({ sessionId: session.id, prompt: 'hi', listening: true });
      expect(mockSendUserMessage).toHaveBeenCalledWith(session.id, 'hi', [], { listening: true });
    });
  });

  describe('runShellCommand', () => {
    it('runs the trimmed command for a running session', async () => {
      const session = await createTestSession({ name: 'Shell Session' });
      mockRunUserShellCommand.mockResolvedValue(undefined);

      await createCaller('auth-session-id').claude.runShellCommand({
        sessionId: session.id,
        command: '  ls -la \n',
      });
      expect(mockRunUserShellCommand).toHaveBeenCalledWith(session.id, 'ls -la');
    });

    it('rejects an empty command', async () => {
      const session = await createTestSession({ name: 'Shell Session' });
      await expect(
        createCaller('auth-session-id').claude.runShellCommand({
          sessionId: session.id,
          command: '   ',
        })
      ).rejects.toThrow();
      expect(mockRunUserShellCommand).not.toHaveBeenCalled();
    });
  });

  describe('respondToPermission', () => {
    it('reports a request that is no longer pending', async () => {
      const session = await createTestSession({ name: 'P Session' });
      const caller = createCaller('auth-session-id');
      await expect(
        caller.claude.respondToPermission({ sessionId: session.id, toolUseId: 'gone', allow: true })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('answerQuestion (fallback path)', () => {
    // With no in-memory query parked, submitLiveToolResponse returns false, so
    // these exercise the resume fallback that runs when the runner is gone
    // (e.g. after a server restart).
    const createRunningSession = () =>
      createTestSession({
        name: 'Q Session',
      });

    it('marks the question answered and resumes with a new turn', async () => {
      const session = await createRunningSession();
      mockIsClaudeRunning.mockReturnValue(false);
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      await caller.claude.answerQuestion({
        sessionId: session.id,
        toolUseId: 'toolu_q1',
        answers: { 'Which approach?': 'Option A' },
      });

      // A synthetic tool_result was persisted so the UI pairs the dangling block.
      const messages = await testPrisma.message.findMany({ where: { sessionId: session.id } });
      const toolResult = messages.find((m) => {
        const content = JSON.parse(m.content);
        return content.message?.content?.[0]?.tool_use_id === 'toolu_q1';
      });
      expect(toolResult).toBeDefined();

      // And the answer was resumed as a new prompt.
      expect(mockSendUserMessage).toHaveBeenCalledWith(
        session.id,
        expect.stringContaining('Option A')
      );
    });

    it('is idempotent: a duplicate answer does not start a second turn', async () => {
      const session = await createRunningSession();
      mockIsClaudeRunning.mockReturnValue(false);
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      const args = {
        sessionId: session.id,
        toolUseId: 'toolu_dup',
        answers: { q: 'A' },
      };

      await caller.claude.answerQuestion(args);
      await caller.claude.answerQuestion(args);

      expect(mockSendUserMessage).toHaveBeenCalledTimes(1);
    });

    it('does not drop a second answer when two tool calls are answered concurrently', async () => {
      // Two different tool_use ids answered at once race on the read-then-insert
      // sequence assignment. Both must be written (with retry) — neither should
      // be silently reported as already-answered.
      const session = await createRunningSession();
      mockIsClaudeRunning.mockReturnValue(false);
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      await Promise.all([
        caller.claude.answerQuestion({
          sessionId: session.id,
          toolUseId: 'toolu_a',
          answers: { q: 'A' },
        }),
        caller.claude.answerQuestion({
          sessionId: session.id,
          toolUseId: 'toolu_b',
          answers: { q: 'B' },
        }),
      ]);

      const messages = await testPrisma.message.findMany({ where: { sessionId: session.id } });
      const toolUseIds = messages
        .map((m) => JSON.parse(m.content).message?.content?.[0]?.tool_use_id)
        .filter(Boolean);
      expect(toolUseIds).toContain('toolu_a');
      expect(toolUseIds).toContain('toolu_b');

      // Sequences must be unique (no collision survived).
      const sequences = messages.map((m) => m.sequence);
      expect(new Set(sequences).size).toBe(sequences.length);
      expect(mockSendUserMessage).toHaveBeenCalledTimes(2);
    });

    it('throws CONFLICT when a query is still processing', async () => {
      const session = await createRunningSession();
      mockIsClaudeRunning.mockReturnValue(true);

      const caller = createCaller('auth-session-id');

      await expect(
        caller.claude.answerQuestion({
          sessionId: session.id,
          toolUseId: 'toolu_busy',
          answers: { q: 'A' },
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(mockSendUserMessage).not.toHaveBeenCalled();
    });
  });

  describe('respondToPlan (fallback path)', () => {
    it('resumes with a revise prompt when changes are requested', async () => {
      const session = await createTestSession({
        name: 'Plan Session',
      });
      mockIsClaudeRunning.mockReturnValue(false);
      mockSendUserMessage.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      await caller.claude.respondToPlan({
        sessionId: session.id,
        toolUseId: 'toolu_plan',
        approve: false,
        feedback: 'use a queue',
      });

      expect(mockSendUserMessage).toHaveBeenCalledWith(
        session.id,
        expect.stringContaining('use a queue')
      );
    });
  });

  describe('interrupt', () => {
    it('should interrupt Claude successfully', async () => {
      const session = await createTestSession({
        name: 'Running Session',
      });

      mockInterruptClaude.mockResolvedValue({ interrupted: true, cancelled: [] });
      mockMarkLastMessageAsInterrupted.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      const result = await caller.claude.interrupt({ sessionId: session.id });

      expect(result).toEqual({ cancelled: [] });
      expect(mockInterruptClaude).toHaveBeenCalledWith(session.id);
      expect(mockMarkLastMessageAsInterrupted).toHaveBeenCalledWith(session.id);
    });

    it('does not mark anything interrupted when no turn is running', async () => {
      const session = await createTestSession({
        name: 'Idle Session',
      });

      mockInterruptClaude.mockResolvedValue({ interrupted: false, cancelled: [] });

      const caller = createCaller('auth-session-id');
      const result = await caller.claude.interrupt({ sessionId: session.id });

      expect(result).toEqual({ cancelled: [] });
      expect(mockMarkLastMessageAsInterrupted).not.toHaveBeenCalled();
    });
  });

  describe('getHistory', () => {
    it('should get message history from the database', async () => {
      const session = await createTestSession({
        name: 'Session with history',
      });

      // Create messages in the database
      await testPrisma.message.createMany({
        data: [
          {
            sessionId: session.id,
            sequence: 0,
            type: 'user',
            content: '{"type":"user","content":"Hello"}',
          },
          {
            sessionId: session.id,
            sequence: 1,
            type: 'assistant',
            content: '{"type":"assistant","content":"Hi there!"}',
          },
          {
            sessionId: session.id,
            sequence: 2,
            type: 'user',
            content: '{"type":"user","content":"How are you?"}',
          },
        ],
      });

      const caller = createCaller('auth-session-id');
      const result = await caller.claude.getHistory({ sessionId: session.id });

      expect(result.messages).toHaveLength(3);
      expect(result.hasMore).toBe(false);

      // Messages should be in chronological order
      expect(result.messages[0].sequence).toBe(0);
      expect(result.messages[0].content).toEqual({ type: 'user', content: 'Hello' });
      expect(result.messages[1].sequence).toBe(1);
      expect(result.messages[2].sequence).toBe(2);
    });

    it('should support backward pagination', async () => {
      const session = await createTestSession({
        name: 'Session with many messages',
      });

      // Create 60 messages
      const messages = Array.from({ length: 60 }, (_, i) => ({
        sessionId: session.id,
        sequence: i,
        type: i % 2 === 0 ? 'user' : 'assistant',
        content: JSON.stringify({ type: i % 2 === 0 ? 'user' : 'assistant', seq: i }),
      }));
      await testPrisma.message.createMany({ data: messages });

      const caller = createCaller('auth-session-id');

      // Get messages before sequence 50
      const result = await caller.claude.getHistory({
        sessionId: session.id,
        cursor: 50,
        limit: 20,
      });

      expect(result.messages).toHaveLength(20);
      expect(result.hasMore).toBe(true);
      // Should be sequences 30-49 in chronological order
      expect(result.messages[0].sequence).toBe(30);
      expect(result.messages[19].sequence).toBe(49);
    });
  });

  describe('tool result bodies', () => {
    const body = 'line\n'.repeat(INLINE_TOOL_RESULT_MAX_CHARS);
    const resultContent = (toolUseId: string, content: unknown) => ({
      type: 'user',
      tool_use_result: { stdout: body },
      message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
    });

    async function seedResults(sessionId: string) {
      await testPrisma.message.createMany({
        data: [
          {
            id: 'call',
            sessionId,
            sequence: 0,
            type: 'assistant',
            content: JSON.stringify({
              type: 'assistant',
              message: { content: [{ type: 'tool_use', id: 't-big', name: 'Bash', input: {} }] },
            }),
          },
          {
            id: 'big',
            sessionId,
            sequence: 1,
            type: 'user',
            display: 'context',
            content: JSON.stringify(resultContent('t-big', [{ type: 'text', text: body }])),
          },
        ],
      });
    }

    it('ships a large body in history only as its summary', async () => {
      const session = await createTestSession();
      await seedResults(session.id);

      const { messages } = await createCaller('auth-session-id').claude.getHistory({
        sessionId: session.id,
      });

      expect(messages.find((m) => m.id === 'big')?.content).toEqual({
        type: 'user',
        message: {
          content: [
            { type: 'tool_result', tool_use_id: 't-big', summary: summarizeToolResult(body) },
          ],
        },
      });
    });

    it('serves the full text on request', async () => {
      const session = await createTestSession();
      await seedResults(session.id);

      const result = await createCaller('auth-session-id').claude.getToolResult({
        sessionId: session.id,
        messageId: 'big',
        toolUseId: 't-big',
      });

      expect(result).toEqual({ text: body });
    });

    it('is NOT_FOUND for another session, another message or an unknown call', async () => {
      const session = await createTestSession();
      const other = await createTestSession();
      await seedResults(session.id);
      const caller = createCaller('auth-session-id');

      for (const input of [
        { sessionId: other.id, messageId: 'big', toolUseId: 't-big' },
        { sessionId: session.id, messageId: 'call', toolUseId: 't-big' },
        { sessionId: session.id, messageId: 'big', toolUseId: 't-other' },
      ]) {
        await expect(caller.claude.getToolResult(input)).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
      }
    });
  });
});
