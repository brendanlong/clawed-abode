import { readFile, rm } from 'fs/promises';
import { resetEnvCache } from '@/lib/env';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { setupTestDb, teardownTestDb, testPrisma, clearTestDb } from '@/test/setup-test-db';
import { createNoRepoSession, createTestSession } from '@/test/fixtures';
import { runMigrationBackfill } from '@/test/migration-backfill';

// Mock external services that have real dependencies (git clone)
const worktreesRoot = await vi.hoisted(async () => {
  const { mkdtemp } = await import('fs/promises');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  return mkdtemp(join(tmpdir(), 'sessions-router-test-'));
});
const mockCloneRepo = vi.hoisted(() => vi.fn());
const mockCreateEmptyWorkspace = vi.hoisted(() => vi.fn());
const mockRemoveWorkspace = vi.hoisted(() => vi.fn());

vi.mock('../services/worktree-manager', () => ({
  cloneRepo: mockCloneRepo,
  createEmptyWorkspace: mockCreateEmptyWorkspace,
  removeWorkspace: mockRemoveWorkspace,
  getSessionWorkspacePath: vi.fn((sessionId: string) => `${worktreesRoot}/${sessionId}`),
  getUploadStagingDir: vi.fn(() => `${worktreesRoot}/.upload-staging`),
}));

// Mock claude-runner
const mockRefreshSessionSettings = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockSendUserMessage = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockStopSession = vi.hoisted(() => vi.fn());
const mockReviveSession = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const mockCleanupSession = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('../services/claude-runner', () => ({
  sendUserMessage: mockSendUserMessage,
  stopSession: mockStopSession,
  cleanupSession: mockCleanupSession,
  isClaudeRunning: vi.fn().mockReturnValue(false),
  notifyUser: vi.fn(),
  getLiveSessionState: vi.fn().mockReturnValue({ running: false, backgroundActive: false }),
  refreshSessionSettings: mockRefreshSessionSettings,
  reviveSession: mockReviveSession,
  deliverAppMessage: vi.fn(),
}));
vi.mock('../services/rate-limit-pause', () => ({
  currentHold: vi.fn().mockReturnValue(null),
  recomputeRateLimitHolds: vi.fn().mockResolvedValue(undefined),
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

const mockSseEvents = vi.hoisted(() => ({
  emitSessionUpdate: vi.fn(),
}));

vi.mock('../services/events', () => ({
  sseEvents: mockSseEvents,
}));

vi.mock('@/lib/logger', async () => (await import('@/test/mock-logger')).mockLoggerModule());

// These will be set in beforeAll after the test DB is set up
let sessionsRouter: Awaited<typeof import('./sessions')>['sessionsRouter'];
let router: Awaited<typeof import('../trpc')>['router'];

const createCaller = (sessionId: string | null) => {
  const testRouter = router({
    sessions: sessionsRouter,
  });
  return testRouter.createCaller({ sessionId });
};

describe('sessionsRouter integration', () => {
  beforeAll(async () => {
    // Set up the test database BEFORE importing the router
    await setupTestDb();

    // Now dynamically import the router (which imports prisma)
    const sessionsModule = await import('./sessions');
    const trpcModule = await import('../trpc');
    sessionsRouter = sessionsModule.sessionsRouter;
    router = trpcModule.router;

    process.env.GITHUB_TOKEN = 'test-github-token';
    resetEnvCache();
  });

  afterAll(async () => {
    await teardownTestDb();
    await rm(worktreesRoot, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await clearTestDb();
    vi.clearAllMocks();
  });

  describe('create', () => {
    it('should create a session in the database', async () => {
      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.create({
        name: 'Test Session',
        repoFullName: 'owner/repo',
        branch: 'main',
        initialPrompt: 'Work on something',
      });

      expect(result.session.name).toBe('Test Session');
      expect(result.session.status).toBe('creating');
      expect(result.session.repoFullName).toBe('owner/repo');
      expect(result.session.branch).toBe('main');

      // Verify in database
      const dbSession = await testPrisma.session.findUnique({
        where: { id: result.session.id },
      });
      expect(dbSession).toBeDefined();
      expect(dbSession!.name).toBe('Test Session');
    });

    it('should send the initial prompt once the clone finishes', async () => {
      mockCloneRepo.mockResolvedValueOnce(undefined);
      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.create({
        name: 'Issue Session',
        repoFullName: 'owner/repo',
        branch: 'main',
        initialPrompt: '  Fix the bug in issue #123  ',
      });

      await vi.waitFor(() => {
        expect(mockSendUserMessage).toHaveBeenCalledWith(
          result.session.id,
          'Fix the bug in issue #123',
          []
        );
      });
      const dbSession = await testPrisma.session.findUnique({ where: { id: result.session.id } });
      expect(dbSession?.status).toBe('running');
    });

    it('should move staged attachments into the workspace and send them with the initial prompt', async () => {
      const { stageUploadedFile, resolveUploadPaths } = await import('../services/uploads');
      const staged = await stageUploadedFile('spec.md', new Blob(['the spec']).stream());

      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.create({
        name: 'With files',
        initialAttachments: [staged.storedName],
      });

      await vi.waitFor(() => {
        expect(mockSendUserMessage).toHaveBeenCalledWith(result.session.id, '', [
          staged.storedName,
        ]);
      });
      const [resolved] = await resolveUploadPaths(result.session.id, [staged.storedName]);
      expect(await readFile(resolved, 'utf8')).toBe('the spec');
    });

    it('should store a per-session model override, trimmed', async () => {
      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.create({
        name: 'Model Session',
        claudeModel: '  sonnet  ',
      });

      expect(result.session.claudeModel).toBe('sonnet');

      const dbSession = await testPrisma.session.findUnique({
        where: { id: result.session.id },
      });
      expect(dbSession!.claudeModel).toBe('sonnet');
    });

    it('should store a per-session effort override only when given', async () => {
      const caller = createCaller('auth-session-id');
      const set = await caller.sessions.create({ name: 'Careful', effortLevel: 'xhigh' });
      const omitted = await caller.sessions.create({ name: 'Default' });

      expect(set.session.effortLevel).toBe('xhigh');
      expect(omitted.session.effortLevel).toBeNull();
    });

    it('should enable the session-management tools only when asked', async () => {
      const caller = createCaller('auth-session-id');
      const enabled = await caller.sessions.create({ name: 'Boss', sessionToolsEnabled: true });
      const omitted = await caller.sessions.create({ name: 'Worker' });

      expect(enabled.session.sessionToolsEnabled).toBe(true);
      expect(omitted.session.sessionToolsEnabled).toBe(false);
    });

    it('should store null claudeModel when omitted or blank', async () => {
      const caller = createCaller('auth-session-id');
      const omitted = await caller.sessions.create({ name: 'No Model' });
      const blank = await caller.sessions.create({ name: 'Blank Model', claudeModel: '   ' });

      expect(omitted.session.claudeModel).toBeNull();
      expect(blank.session.claudeModel).toBeNull();
    });

    it('should require authentication', async () => {
      const caller = createCaller(null);

      await expect(
        caller.sessions.create({
          name: 'Test',
          repoFullName: 'owner/repo',
          branch: 'main',
          initialPrompt: 'Do something',
        })
      ).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
    });

    it('should validate repoFullName format', async () => {
      const caller = createCaller('auth-session-id');

      await expect(
        caller.sessions.create({
          name: 'Test',
          repoFullName: 'invalid-format',
          branch: 'main',
          initialPrompt: 'Do something',
        })
      ).rejects.toThrow();
    });

    it('should create a no-repo session with null repoFullName and branch', async () => {
      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.create({
        name: 'Workspace Session',
      });

      expect(result.session.name).toBe('Workspace Session');
      expect(result.session.status).toBe('creating');
      expect(result.session.repoFullName).toBeNull();
      expect(result.session.branch).toBeNull();

      // Verify in database
      const dbSession = await testPrisma.session.findUnique({
        where: { id: result.session.id },
      });
      expect(dbSession).toBeDefined();
      expect(dbSession!.repoFullName).toBeNull();
      expect(dbSession!.branch).toBeNull();
    });
  });

  describe('list', () => {
    it('should list all sessions from the database', async () => {
      // Create sessions directly in the database
      await testPrisma.session.createMany({
        data: [
          {
            name: 'Session 1',
            repoFullName: 'owner/repo1',
            branch: 'main',
            status: 'running',
          },
          {
            name: 'Session 2',
            repoFullName: 'owner/repo2',
            branch: 'develop',
            status: 'stopped',
          },
        ],
      });

      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.list({});

      expect(result.sessions).toHaveLength(2);
      expect(result.sessions.map((s) => s.name).sort()).toEqual(['Session 1', 'Session 2']);
      // No in-memory query exists for either session, so no turn is active.
      expect(result.sessions.every((s) => s.turnActive === false)).toBe(true);
    });

    it('orders sessions by lastActivityAt, most recent first', async () => {
      await testPrisma.session.createMany({
        data: [
          {
            name: 'Oldest activity',
            status: 'stopped',
            lastActivityAt: new Date('2024-01-01T00:00:00Z'),
          },
          {
            name: 'Newest activity',
            status: 'stopped',
            lastActivityAt: new Date('2024-03-01T00:00:00Z'),
          },
          {
            name: 'Middle activity',
            status: 'running',
            lastActivityAt: new Date('2024-02-01T00:00:00Z'),
          },
        ],
      });

      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.list({});

      expect(result.sessions.map((s) => s.name)).toEqual([
        'Newest activity',
        'Middle activity',
        'Oldest activity',
      ]);
    });

    it('should filter by status', async () => {
      await testPrisma.session.createMany({
        data: [
          {
            name: 'Running 1',
            repoFullName: 'owner/repo',
            branch: 'main',
            status: 'running',
          },
          {
            name: 'Running 2',
            repoFullName: 'owner/repo',
            branch: 'main',
            status: 'running',
          },
          {
            name: 'Stopped 1',
            repoFullName: 'owner/repo',
            branch: 'main',
            status: 'stopped',
          },
        ],
      });

      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.list({ status: 'running' });

      expect(result.sessions).toHaveLength(2);
      expect(result.sessions.every((s) => s.status === 'running')).toBe(true);
    });

    it('returns only archived sessions when status is archived, none otherwise', async () => {
      await testPrisma.session.createMany({
        data: [
          { name: 'Active', status: 'running' },
          { name: 'Archived', status: 'archived' },
        ],
      });

      const caller = createCaller('auth-session-id');
      expect((await caller.sessions.list({})).sessions.map((s) => s.name)).toEqual(['Active']);
      expect(
        (await caller.sessions.list({ status: 'archived' })).sessions.map((s) => s.name)
      ).toEqual(['Archived']);
    });

    it('filters by a case-insensitive search over name, repo, and current branch', async () => {
      await testPrisma.session.createMany({
        data: [
          { name: 'Fix Login Bug', status: 'running' },
          { name: 'Other', status: 'running', repoFullName: 'owner/login-app' },
          { name: 'Branchy', status: 'stopped', currentBranch: 'brendanlong/login' },
          { name: 'Unrelated', status: 'running', currentBranch: 'main' },
          { name: 'Archived login', status: 'archived' },
        ],
      });

      const caller = createCaller('auth-session-id');
      const names = async (input: { search: string; status?: 'archived' }) =>
        (await caller.sessions.list(input)).sessions.map((s) => s.name).sort();
      expect(await names({ search: '  LOGIN ' })).toEqual(['Branchy', 'Fix Login Bug', 'Other']);
      expect(await names({ search: 'login', status: 'archived' })).toEqual(['Archived login']);
      expect(await names({ search: '' })).toHaveLength(4);
    });

    it('searches the repo by its name, not its clone URL', async () => {
      await testPrisma.session.createMany({
        data: [
          { name: 'Repo session', status: 'running', repoFullName: 'owner/app' },
          { name: 'Workspace', status: 'running' },
        ],
      });

      const caller = createCaller('auth-session-id');
      const names = async (search: string) =>
        (await caller.sessions.list({ search })).sessions.map((s) => s.name);
      expect(await names('github')).toEqual([]);
      expect(await names('https')).toEqual([]);
      expect(await names('.git')).toEqual([]);
      expect(await names('owner/app')).toEqual(['Repo session']);
    });

    it('migrates stored clone URLs to owner/repo', async () => {
      const urls = [
        'https://github.com/o/r.git',
        'https://github.com/o/r',
        'https://github.com/o/x.github.io.git',
        null,
      ];
      const ids = await Promise.all(
        urls.map(async (repoFullName) => {
          const { id } = await testPrisma.session.create({
            data: { name: 'Migrated', status: 'running', repoFullName },
          });
          return id;
        })
      );

      await runMigrationBackfill('_session_repo_full_name');

      const rows = await testPrisma.session.findMany({
        where: { id: { in: ids } },
        select: { id: true, repoFullName: true },
      });
      const byId = new Map(rows.map((r) => [r.id, r.repoFullName]));
      expect(ids.map((id) => byId.get(id))).toEqual(['o/r', 'o/r', 'o/x.github.io', null]);
    });

    it('paginates a search without skipping matches', async () => {
      await testPrisma.session.createMany({
        data: ['match 1', 'skip', 'match 2', 'match 3'].map((name, i) => ({
          name,
          status: 'running',
          lastActivityAt: new Date(Date.UTC(2024, 0, 10 - i)),
        })),
      });

      const caller = createCaller('auth-session-id');
      const first = await caller.sessions.list({ search: 'match', limit: 2 });
      const second = await caller.sessions.list({
        search: 'match',
        limit: 2,
        cursor: first.nextCursor,
      });
      expect(first.sessions.map((s) => s.name)).toEqual(['match 1', 'match 2']);
      expect(second.sessions.map((s) => s.name)).toEqual(['match 3']);
      expect(second.nextCursor).toBeUndefined();
    });

    it('pins starred sessions first, most recent first among them, across pages', async () => {
      const day = (d: number) => new Date(Date.UTC(2024, 0, d));
      await testPrisma.session.createMany({
        data: [
          { name: 'Newest', status: 'stopped', lastActivityAt: day(9) },
          { name: 'Old starred', status: 'stopped', starred: true, lastActivityAt: day(1) },
          { name: 'Middle', status: 'stopped', lastActivityAt: day(5) },
          { name: 'New starred', status: 'stopped', starred: true, lastActivityAt: day(6) },
          { name: 'Oldest', status: 'stopped', lastActivityAt: day(2) },
        ],
      });

      const caller = createCaller('auth-session-id');
      const all = await caller.sessions.list({});
      const expected = ['New starred', 'Old starred', 'Newest', 'Middle', 'Oldest'];
      expect(all.sessions.map((s) => s.name)).toEqual(expected);

      for (const limit of [1, 2, 3]) {
        const seen: string[] = [];
        let cursor = undefined as (typeof all)['nextCursor'];
        do {
          const page = await caller.sessions.list({ limit, cursor });
          seen.push(...page.sessions.map((s) => s.name));
          cursor = page.nextCursor;
        } while (cursor);
        expect(seen).toEqual(expected);
      }
    });

    it('paginates by (lastActivityAt, id) cursor without skipping ties', async () => {
      const sameInstant = new Date('2024-02-01T00:00:00Z');
      await testPrisma.session.createMany({
        data: [
          { name: 'Newest', status: 'stopped', lastActivityAt: new Date('2024-03-01T00:00:00Z') },
          { name: 'Tie A', status: 'stopped', lastActivityAt: sameInstant },
          { name: 'Tie B', status: 'stopped', lastActivityAt: sameInstant },
          { name: 'Tie C', status: 'stopped', lastActivityAt: sameInstant },
          { name: 'Oldest', status: 'stopped', lastActivityAt: new Date('2024-01-01T00:00:00Z') },
        ],
      });

      const caller = createCaller('auth-session-id');
      const seen: string[] = [];
      let cursor: { at: string; id: string; pinned: boolean } | undefined;
      let pages = 0;
      do {
        const page = await caller.sessions.list({ limit: 2, cursor });
        expect(page.sessions.length).toBeLessThanOrEqual(2);
        seen.push(...page.sessions.map((s) => s.name));
        cursor = page.nextCursor;
        pages++;
      } while (cursor);

      expect(pages).toBe(3);
      expect(seen).toHaveLength(5);
      expect(new Set(seen).size).toBe(5);
      expect(seen[0]).toBe('Newest');
      expect(seen[4]).toBe('Oldest');
    });

    it('decodes the persisted pull request and omits heavy columns', async () => {
      const pr = {
        number: 7,
        title: 'Add thing',
        state: 'open',
        draft: false,
        url: 'https://github.com/owner/repo/pull/7',
        author: 'octocat',
        stackedOn: null,
        updatedAt: '2024-01-01T00:00:00Z',
        headBranch: 'add-thing',
        headSha: 'abc',
        checks: 'success',
      };
      await testPrisma.session.createMany({
        data: [
          { name: 'With PR', status: 'running', pullRequest: JSON.stringify(pr) },
          { name: 'Bad JSON', status: 'running', pullRequest: '{not json' },
        ],
      });

      const caller = createCaller('auth-session-id');
      const { sessions } = await caller.sessions.list({});
      expect(sessions.find((s) => s.name === 'With PR')?.pullRequest).toEqual(pr);
      expect(sessions.find((s) => s.name === 'Bad JSON')?.pullRequest).toBeNull();
      expect(sessions[0]).not.toHaveProperty('sessionScope');
      expect(sessions[0]).not.toHaveProperty('messageSequence');
    });
  });

  describe('byAgentName', () => {
    it('finds the session with that agent name, including archived ones', async () => {
      const session = await createNoRepoSession({
        name: 'Sender',
        agentName: 'math-opus-1a2b',
        status: 'archived',
      });
      await createNoRepoSession({ name: 'Other', agentName: 'other-cafe' });

      const result = await createCaller('auth-session-id').sessions.byAgentName({
        agentName: 'math-opus-1a2b',
      });

      expect(result.session).toEqual({ id: session.id, name: 'Sender' });
    });

    it('returns null for an unknown agent name', async () => {
      const result = await createCaller('auth-session-id').sessions.byAgentName({
        agentName: 'nobody-0000',
      });

      expect(result.session).toBeNull();
    });
  });

  describe('getEditorUrl', () => {
    afterEach(() => {
      delete process.env.CODE_SERVER_URL;
      resetEnvCache();
    });

    it('returns a deep link into the session worktree when configured', async () => {
      process.env.CODE_SERVER_URL = 'https://host.ts.net:8443';
      resetEnvCache();
      const session = await createNoRepoSession({
        name: 'Test Session',
      });

      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.getEditorUrl({ sessionId: session.id });

      // Opens the workspace root (not the repo subfolder) so all of the
      // session's files are visible — the repo clone plus the uploads/ sibling.
      expect(result.url).toBe(
        `https://host.ts.net:8443/?folder=${encodeURIComponent(`${worktreesRoot}/${session.id}`)}`
      );
    });

    it('returns null when CODE_SERVER_URL is not configured', async () => {
      const session = await createNoRepoSession({
        name: 'Test Session',
      });

      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.getEditorUrl({ sessionId: session.id });

      expect(result.url).toBeNull();
    });

    it('returns null for an archived session even when configured', async () => {
      process.env.CODE_SERVER_URL = 'https://host.ts.net:8443';
      resetEnvCache();
      const session = await createNoRepoSession({
        name: 'Archived Session',
        status: 'archived',
      });

      const caller = createCaller('auth-session-id');
      const result = await caller.sessions.getEditorUrl({ sessionId: session.id });

      expect(result.url).toBeNull();
    });
  });

  describe('start', () => {
    it('should start a stopped session and update the database', async () => {
      const session = await createTestSession({
        name: 'Stopped Session',
        status: 'stopped',
      });

      const caller = createCaller('auth-session-id');
      await caller.sessions.start({ sessionId: session.id });

      const dbSession = await testPrisma.session.findUnique({ where: { id: session.id } });
      expect(dbSession!.status).toBe('running');
      // Its CLI starts now, so other sessions can reach it before it gets a prompt.
      expect(mockReviveSession).toHaveBeenCalledWith(session.id);
    });

    it('should not start an already running session', async () => {
      const session = await createTestSession({
        name: 'Running Session',
      });

      const caller = createCaller('auth-session-id');
      await caller.sessions.start({ sessionId: session.id });

      const dbSession = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(dbSession.status).toBe('running');
    });

    it('should reject starting a session that is still being set up', async () => {
      const session = await createNoRepoSession({ name: 'Creating', status: 'creating' });

      const caller = createCaller('auth-session-id');
      await expect(caller.sessions.start({ sessionId: session.id })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
    });

    it('should refuse to revive a session whose setup failed, even via stop', async () => {
      mockCloneRepo.mockRejectedValueOnce(new Error('clone failed'));
      const caller = createCaller('auth-session-id');
      const { session } = await caller.sessions.create({
        name: 'Failed setup',
        repoFullName: 'owner/repo',
        branch: 'main',
      });
      await vi.waitFor(async () => {
        const row = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
        expect(row.status).toBe('error');
      });

      await expect(caller.sessions.start({ sessionId: session.id })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
      await caller.sessions.stop({ sessionId: session.id });
      await expect(caller.sessions.start({ sessionId: session.id })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });

      const row = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(row.status).toBe('error');
    });

    it('should reject starting an archived session', async () => {
      const session = await createNoRepoSession({
        name: 'Archived Session',
        status: 'archived',
      });

      const caller = createCaller('auth-session-id');
      await expect(caller.sessions.start({ sessionId: session.id })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
      });
    });
  });

  describe('stop', () => {
    it('should leave a session that is still being set up to its setup', async () => {
      const session = await createNoRepoSession({ name: 'Creating', status: 'creating' });

      await createCaller('auth-session-id').sessions.stop({ sessionId: session.id });

      const dbSession = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(dbSession.status).toBe('creating');
    });

    it('should stop a running session and update the database', async () => {
      const session = await createTestSession({
        name: 'Running Session',
      });

      const caller = createCaller('auth-session-id');
      await caller.sessions.stop({ sessionId: session.id });

      const dbSession = await testPrisma.session.findUnique({ where: { id: session.id } });
      expect(dbSession!.status).toBe('stopped');
    });

    it('should withdraw a pending rate-limit resume nudge and restart notice', async () => {
      const session = await createTestSession({ name: 'Paused Session' });
      await testPrisma.session.update({
        where: { id: session.id },
        data: { resumeAfterRateLimit: true, restartNotice: 'The server restarted.' },
      });

      const caller = createCaller('auth-session-id');
      await caller.sessions.stop({ sessionId: session.id });

      const dbSession = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(dbSession.resumeAfterRateLimit).toBe(false);
      expect(dbSession.restartNotice).toBeNull();
    });

    it('should tear down the query but leave an archived session archived', async () => {
      const session = await createNoRepoSession({
        name: 'Archived Session',
        status: 'archived',
      });

      const caller = createCaller('auth-session-id');
      await caller.sessions.stop({ sessionId: session.id });

      // A query can be re-established on an archived session by a concurrent
      // send, so stop still has to kill it — it just must not un-archive.
      expect(mockStopSession).toHaveBeenCalledWith(session.id);

      const dbSession = await testPrisma.session.findUnique({ where: { id: session.id } });
      expect(dbSession!.status).toBe('archived');
    });
  });

  describe('rename', () => {
    it('should update the session name without changing the id', async () => {
      const session = await createNoRepoSession({
        name: 'Old Name',
      });

      const caller = createCaller('auth-session-id');
      await caller.sessions.rename({ sessionId: session.id, name: 'New Name' });

      const dbSession = await testPrisma.session.findUnique({ where: { id: session.id } });
      expect(dbSession!.name).toBe('New Name');
      expect(dbSession!.id).toBe(session.id);
    });

    it('should trim whitespace from the new name', async () => {
      const session = await createNoRepoSession({
        name: 'Old Name',
      });

      const caller = createCaller('auth-session-id');
      await caller.sessions.rename({ sessionId: session.id, name: '  Trimmed Name  ' });

      const dbSession = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(dbSession.name).toBe('Trimmed Name');
    });

    it('should reject an empty name', async () => {
      const session = await createNoRepoSession({
        name: 'Old Name',
      });

      const caller = createCaller('auth-session-id');
      await expect(
        caller.sessions.rename({ sessionId: session.id, name: '   ' })
      ).rejects.toThrow();
    });

    it('should emit a session update event', async () => {
      const session = await createNoRepoSession({
        name: 'Old Name',
      });

      mockSseEvents.emitSessionUpdate.mockClear();
      const caller = createCaller('auth-session-id');
      await caller.sessions.rename({ sessionId: session.id, name: 'New Name' });

      expect(mockSseEvents.emitSessionUpdate).toHaveBeenCalledWith(
        session.id,
        expect.objectContaining({ name: 'New Name' })
      );
    });
  });

  describe('setModel', () => {
    const createRunningSession = (claudeModel: string | null = null) =>
      createNoRepoSession({
        name: 'Model Session',
        claudeModel,
      });

    it('should set the per-session model override', async () => {
      const session = await createRunningSession();

      const caller = createCaller('auth-session-id');
      await caller.sessions.setModel({ sessionId: session.id, claudeModel: 'sonnet' });

      const dbSession = await testPrisma.session.findUnique({ where: { id: session.id } });
      expect(dbSession!.claudeModel).toBe('sonnet');
    });

    it('should trim the model and collapse blank to null', async () => {
      const session = await createRunningSession('opus');

      const caller = createCaller('auth-session-id');
      const modelOf = async () =>
        (await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } })).claudeModel;
      await caller.sessions.setModel({ sessionId: session.id, claudeModel: '  haiku  ' });
      expect(await modelOf()).toBe('haiku');

      await caller.sessions.setModel({ sessionId: session.id, claudeModel: '   ' });
      expect(await modelOf()).toBeNull();
    });

    it('should clear the override with null', async () => {
      const session = await createRunningSession('opus');

      const caller = createCaller('auth-session-id');
      await caller.sessions.setModel({ sessionId: session.id, claudeModel: null });

      const dbSession = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(dbSession.claudeModel).toBeNull();
    });

    it('should apply the change to the live query', async () => {
      const session = await createRunningSession();
      mockRefreshSessionSettings.mockClear();

      const caller = createCaller('auth-session-id');
      await caller.sessions.setModel({ sessionId: session.id, claudeModel: 'sonnet' });

      expect(mockRefreshSessionSettings).toHaveBeenCalledWith(session.id);
    });

    it('should emit a session update event', async () => {
      const session = await createRunningSession();
      mockSseEvents.emitSessionUpdate.mockClear();

      const caller = createCaller('auth-session-id');
      await caller.sessions.setModel({ sessionId: session.id, claudeModel: 'sonnet' });

      expect(mockSseEvents.emitSessionUpdate).toHaveBeenCalledWith(
        session.id,
        expect.objectContaining({ claudeModel: 'sonnet' })
      );
    });

    it('should reject changing the model of an archived session', async () => {
      const session = await createNoRepoSession({
        name: 'Archived',
        status: 'archived',
      });

      const caller = createCaller('auth-session-id');
      await expect(
        caller.sessions.setModel({ sessionId: session.id, claudeModel: 'sonnet' })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    });
  });

  describe('setEffort', () => {
    it('should set and clear the per-session effort and apply it to the live query', async () => {
      const session = await createNoRepoSession({ name: 'Effort Session' });
      mockRefreshSessionSettings.mockClear();
      const caller = createCaller('auth-session-id');
      const effortOf = async () =>
        (await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } })).effortLevel;

      await caller.sessions.setEffort({ sessionId: session.id, effortLevel: 'max' });
      expect(await effortOf()).toBe('max');
      expect(mockRefreshSessionSettings).toHaveBeenCalledWith(session.id);

      await caller.sessions.setEffort({ sessionId: session.id, effortLevel: null });
      expect(await effortOf()).toBeNull();
    });

    it('should reject an unknown level', async () => {
      const session = await createNoRepoSession({ name: 'Effort Session' });
      const caller = createCaller('auth-session-id');
      await expect(
        caller.sessions.setEffort({
          sessionId: session.id,
          effortLevel: 'extreme' as unknown as 'max',
        })
      ).rejects.toThrow();
    });
  });

  describe('setSessionTools', () => {
    it('should toggle the tools and apply the change to the live query', async () => {
      const session = await createNoRepoSession({ name: 'Boss' });
      mockRefreshSessionSettings.mockClear();

      const caller = createCaller('auth-session-id');
      const toolsOf = async () =>
        (await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } }))
          .sessionToolsEnabled;
      await caller.sessions.setSessionTools({ sessionId: session.id, enabled: true });
      expect(await toolsOf()).toBe(true);
      expect(mockRefreshSessionSettings).toHaveBeenCalledWith(session.id);

      await caller.sessions.setSessionTools({ sessionId: session.id, enabled: false });
      const row = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(row.sessionToolsEnabled).toBe(false);
    });

    it('should reject changing an archived session', async () => {
      const session = await createNoRepoSession({ name: 'Archived', status: 'archived' });

      await expect(
        createCaller('auth-session-id').sessions.setSessionTools({
          sessionId: session.id,
          enabled: true,
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    });
  });

  describe('setStarred', () => {
    it('stars and unstars a session without changing its activity time', async () => {
      const session = await createNoRepoSession({ name: 'Pin me' });
      const caller = createCaller('auth-session-id');
      const rowOf = () => testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      const before = await rowOf();

      await caller.sessions.setStarred({ sessionId: session.id, starred: true });
      expect((await rowOf()).starred).toBe(true);
      expect((await rowOf()).lastActivityAt).toEqual(before.lastActivityAt);

      await caller.sessions.setStarred({ sessionId: session.id, starred: false });
      expect((await rowOf()).starred).toBe(false);
    });

    it('rejects starring an archived session', async () => {
      const session = await createNoRepoSession({ name: 'Archived', status: 'archived' });
      await expect(
        createCaller('auth-session-id').sessions.setStarred({
          sessionId: session.id,
          starred: true,
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    });

    it('unstars a session when it is archived', async () => {
      const session = await createNoRepoSession({ name: 'Starred', starred: true });
      mockRemoveWorkspace.mockResolvedValue(undefined);
      await createCaller('auth-session-id').sessions.delete({ sessionId: session.id });
      const row = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(row.starred).toBe(false);
    });
  });

  describe('delete (archive)', () => {
    it('should archive a session and clean up resources but keep messages', async () => {
      const session = await createTestSession({
        name: 'Session to archive',
      });

      // Add some messages
      await testPrisma.message.create({
        data: {
          sessionId: session.id,
          sequence: 0,
          type: 'user',
          content: '{}',
        },
      });

      mockRemoveWorkspace.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      await caller.sessions.delete({ sessionId: session.id });
      expect(mockRemoveWorkspace).toHaveBeenCalledWith(session.id);

      // Verify session was archived (not deleted)
      const dbSession = await testPrisma.session.findUnique({ where: { id: session.id } });
      expect(dbSession).not.toBeNull();
      expect(dbSession!.status).toBe('archived');
      // Verify messages were preserved
      const messages = await testPrisma.message.findMany({ where: { sessionId: session.id } });
      expect(messages).toHaveLength(1);
    });

    it('removes the workspace only after the session processes are stopped', async () => {
      const session = await createTestSession({ name: 'Session with a daemon' });
      let releaseStop!: () => void;
      mockCleanupSession.mockReturnValueOnce(new Promise<void>((r) => (releaseStop = r)));
      mockRemoveWorkspace.mockResolvedValue(undefined);

      const caller = createCaller('auth-session-id');
      const deleting = caller.sessions.delete({ sessionId: session.id });
      // Archived (so nothing can revive it) before the stop finishes, but the
      // workspace is kept until then.
      await vi.waitFor(async () => {
        const row = await testPrisma.session.findUnique({ where: { id: session.id } });
        expect(row?.status).toBe('archived');
      });
      expect(mockRemoveWorkspace).not.toHaveBeenCalled();

      releaseStop();
      await deleting;
      expect(mockRemoveWorkspace).toHaveBeenCalledWith(session.id);
    });

    it('should be idempotent for already archived sessions', async () => {
      const session = await createTestSession({
        name: 'Already archived session',
        status: 'archived',
      });

      const caller = createCaller('auth-session-id');
      await caller.sessions.delete({ sessionId: session.id });
      expect(mockRemoveWorkspace).not.toHaveBeenCalled();
    });
  });

  // A concurrent delete can archive the row after sessionProcedure loaded it.
  // Simulate that by archiving the row but handing the procedure the stale copy.
  describe('racing a concurrent archive', () => {
    const archivedBehindTheLoad = async (status: string) => {
      const session = await createNoRepoSession({ name: 'Racing', status });
      vi.spyOn(testPrisma.session, 'findUnique').mockResolvedValueOnce(session);
      await testPrisma.session.update({ where: { id: session.id }, data: { status: 'archived' } });
      return session;
    };
    const statusOf = async (id: string) =>
      (await testPrisma.session.findUniqueOrThrow({ where: { id } })).status;

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('stop leaves the session archived', async () => {
      const session = await archivedBehindTheLoad('running');

      await createCaller('auth-session-id').sessions.stop({ sessionId: session.id });

      expect(await statusOf(session.id)).toBe('archived');
      expect(mockStopSession).toHaveBeenCalledWith(session.id);
    });

    it('start refuses to revive the session', async () => {
      const session = await archivedBehindTheLoad('stopped');

      await expect(
        createCaller('auth-session-id').sessions.start({ sessionId: session.id })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(await statusOf(session.id)).toBe('archived');
    });

    it('setModel refuses to write', async () => {
      const session = await archivedBehindTheLoad('running');

      await expect(
        createCaller('auth-session-id').sessions.setModel({
          sessionId: session.id,
          claudeModel: 'sonnet',
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      const row = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(row.claudeModel).toBeNull();
    });

    it('a second delete leaves workspace removal to the first', async () => {
      const session = await archivedBehindTheLoad('running');

      await createCaller('auth-session-id').sessions.delete({ sessionId: session.id });

      // Still tears down, in case a concurrent send re-established a query.
      expect(mockCleanupSession).toHaveBeenCalledWith(session.id);
      expect(mockRemoveWorkspace).not.toHaveBeenCalled();
      expect(mockSseEvents.emitSessionUpdate).not.toHaveBeenCalled();
    });

    it('setup deleted before it starts cloning never clones', async () => {
      // Archive the row just ahead of setup's first write.
      const updateManyAndReturn = testPrisma.session.updateManyAndReturn.bind(testPrisma.session);
      vi.spyOn(testPrisma.session, 'updateManyAndReturn').mockImplementationOnce(((
        args: Parameters<typeof updateManyAndReturn>[0]
      ) =>
        testPrisma.session
          .updateMany({ data: { status: 'archived' } })
          .then(() => updateManyAndReturn(args))) as unknown as typeof updateManyAndReturn);

      const { session } = await createCaller('auth-session-id').sessions.create({
        name: 'Deleted before clone',
        repoFullName: 'owner/repo',
        branch: 'main',
        initialPrompt: 'Do something',
      });

      await vi.waitFor(() => expect(testPrisma.session.updateManyAndReturn).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(mockCloneRepo).not.toHaveBeenCalled();
      expect(mockSendUserMessage).not.toHaveBeenCalled();
      expect(await statusOf(session.id)).toBe('archived');
    });

    it('a clone that finishes after delete leaves the session archived and cleans up', async () => {
      let finishClone!: () => void;
      mockCloneRepo.mockReturnValueOnce(
        new Promise<void>((resolve) => (finishClone = () => resolve()))
      );
      mockRemoveWorkspace.mockResolvedValue(undefined);
      const caller = createCaller('auth-session-id');
      const { session } = await caller.sessions.create({
        name: 'Deleted mid-clone',
        repoFullName: 'owner/repo',
        branch: 'main',
        initialPrompt: 'Do something',
      });
      await vi.waitFor(() => expect(mockCloneRepo).toHaveBeenCalled());

      await caller.sessions.delete({ sessionId: session.id });
      expect(mockRemoveWorkspace).toHaveBeenCalledTimes(1);

      finishClone();
      // The late clone wrote into the removed workspace, so setup removes it again.
      await vi.waitFor(() => expect(mockRemoveWorkspace).toHaveBeenCalledTimes(2));
      expect(await statusOf(session.id)).toBe('archived');
      expect(mockSendUserMessage).not.toHaveBeenCalled();
    });

    it('a clone that fails after delete leaves the session archived', async () => {
      let failClone!: () => void;
      mockCloneRepo.mockReturnValueOnce(
        new Promise((_, reject) => (failClone = () => reject(new Error('clone failed'))))
      );
      mockRemoveWorkspace.mockResolvedValue(undefined);
      const caller = createCaller('auth-session-id');
      const { session } = await caller.sessions.create({
        name: 'Deleted mid-clone',
        repoFullName: 'owner/repo',
        branch: 'main',
      });
      await vi.waitFor(() => expect(mockCloneRepo).toHaveBeenCalled());

      await caller.sessions.delete({ sessionId: session.id });
      failClone();

      await vi.waitFor(() => expect(mockRemoveWorkspace).toHaveBeenCalledTimes(2));
      const row = await testPrisma.session.findUniqueOrThrow({ where: { id: session.id } });
      expect(row.status).toBe('archived');
      expect(row.statusMessage).not.toBe('clone failed');
    });
  });
});
