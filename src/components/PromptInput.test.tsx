import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PromptInput } from './PromptInput';

// Mock the upload hook so a file can be attached without hitting /api/upload.
const { mockUpload } = vi.hoisted(() => ({ mockUpload: vi.fn() }));
vi.mock('@/hooks/useFileUpload', () => ({
  useFileUpload: () => ({
    upload: mockUpload,
    uploading: false,
    error: null,
    clearError: vi.fn(),
  }),
}));

describe('PromptInput', () => {
  const defaultProps = {
    sessionId: 'test-session-id',
    onSubmit: vi.fn(),
    onInterrupt: vi.fn(),
    isRunning: false,
    isInterrupting: false,
    disabled: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('rendering', () => {
    it('renders textarea and send button', () => {
      render(<PromptInput {...defaultProps} />);

      expect(screen.getByRole('textbox')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /send/i })).toBeInTheDocument();
    });

    it('shows default placeholder when idle', () => {
      render(<PromptInput {...defaultProps} />);

      expect(screen.getByPlaceholderText(/message claude/i)).toBeInTheDocument();
    });

    it('invites sending anyway while Claude is working', () => {
      render(<PromptInput {...defaultProps} isRunning={true} />);

      expect(screen.getByPlaceholderText(/claude is working.*send anyway/i)).toBeInTheDocument();
    });

    it('shows "Session is not running" placeholder when disabled', () => {
      render(<PromptInput {...defaultProps} disabled={true} />);

      expect(screen.getByPlaceholderText(/session is not running/i)).toBeInTheDocument();
    });
  });

  describe('send button behavior', () => {
    it('shows both Stop and Send buttons when Claude is running', () => {
      render(<PromptInput {...defaultProps} isRunning={true} />);

      // Stop interrupts the current turn; Send delivers into it.
      expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^send$/i })).toBeInTheDocument();
    });

    it('shows "Stopping..." when isInterrupting is true', () => {
      render(<PromptInput {...defaultProps} isRunning={true} isInterrupting={true} />);

      expect(screen.getByRole('button', { name: /stopping/i })).toBeInTheDocument();
    });

    it('disables send button when input is empty', () => {
      render(<PromptInput {...defaultProps} />);

      expect(screen.getByRole('button', { name: /send/i })).toBeDisabled();
    });

    it('disables send button when component is disabled', () => {
      render(<PromptInput {...defaultProps} disabled={true} />);

      expect(screen.getByRole('button', { name: /send/i })).toBeDisabled();
    });

    it('enables send button when input has content', async () => {
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} />);

      await user.type(screen.getByRole('textbox'), 'Hello');

      expect(screen.getByRole('button', { name: /send/i })).not.toBeDisabled();
    });

    it('disables stop button when isInterrupting is true', () => {
      render(<PromptInput {...defaultProps} isRunning={true} isInterrupting={true} />);

      expect(screen.getByRole('button', { name: /stopping/i })).toBeDisabled();
    });
  });

  describe('form submission', () => {
    it('calls onSubmit with trimmed prompt when send button is clicked', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} />);

      await user.type(screen.getByRole('textbox'), '  Hello world  ');
      await user.click(screen.getByRole('button', { name: /send/i }));

      expect(onSubmit).toHaveBeenCalledWith('Hello world', undefined);
    });

    it('clears input after successful submission', async () => {
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'Test message');
      await user.click(screen.getByRole('button', { name: /send/i }));

      expect(textarea).toHaveValue('');
    });

    it('does not call onSubmit when input is empty', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} />);

      await user.click(screen.getByRole('button', { name: /send/i }));

      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('does not call onSubmit when input is only whitespace', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} />);

      await user.type(screen.getByRole('textbox'), '   ');
      await user.click(screen.getByRole('button', { name: /send/i }));

      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('does not call onSubmit when disabled', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} disabled={true} />);

      // Try to type (won't work since disabled)
      await user.type(screen.getByRole('textbox'), 'Test');
      await user.click(screen.getByRole('button', { name: /send/i }));

      expect(screen.getByRole('button', { name: /send/i })).toBeDisabled();
      expect(onSubmit).not.toHaveBeenCalled();
    });

    it('sends while running (the message interleaves into the turn)', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} isRunning={true} />);

      // The composer stays usable while running — sends go straight to the agent.
      const textarea = screen.getByRole('textbox');
      expect(textarea).not.toBeDisabled();
      await user.type(textarea, 'btw also do this');
      await user.click(screen.getByRole('button', { name: /send/i }));

      expect(onSubmit).toHaveBeenCalledWith('btw also do this', undefined);
    });
  });

  describe('send failure handling', () => {
    it('restores the typed text and shows an error when the send rejects', async () => {
      const onSubmit = vi.fn().mockRejectedValue(new Error('Queue is full'));
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'important message');
      await user.click(screen.getByRole('button', { name: /send/i }));

      // The failed text is restored so it isn't lost, and the error surfaces.
      await waitFor(() => expect(textarea).toHaveValue('important message'));
      expect(screen.getByText('Queue is full')).toBeInTheDocument();
    });

    it('does not restore text if the user started a new message before the error', async () => {
      let rejectSend: (reason: Error) => void = () => {};
      const onSubmit = vi.fn().mockReturnValue(
        new Promise((_, reject) => {
          rejectSend = reject;
        })
      );
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'first');
      await user.click(screen.getByRole('button', { name: /send/i }));
      // Composer cleared optimistically; user starts typing a new message.
      await user.type(textarea, 'second');

      rejectSend(new Error('boom'));

      // The in-progress new message is preserved (not clobbered by the restore).
      await waitFor(() => expect(screen.getByText('boom')).toBeInTheDocument());
      expect(textarea).toHaveValue('second');
    });

    it('clears the send error when the user edits the composer', async () => {
      const onSubmit = vi.fn().mockRejectedValue(new Error('Queue is full'));
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'msg');
      await user.click(screen.getByRole('button', { name: /send/i }));
      await waitFor(() => expect(screen.getByText('Queue is full')).toBeInTheDocument());

      await user.type(textarea, '!');
      expect(screen.queryByText('Queue is full')).not.toBeInTheDocument();
    });

    it('restores attachments (not just text) when the send rejects', async () => {
      const attachment = {
        name: 'photo.png',
        storedName: 'x1_photo.png',
        path: '/tmp/x1_photo.png',
      };
      mockUpload.mockResolvedValue([attachment]);
      const onSubmit = vi.fn().mockRejectedValue(new Error('Queue is full'));
      const user = userEvent.setup();
      const { container } = render(<PromptInput {...defaultProps} onSubmit={onSubmit} />);

      const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
      await user.upload(fileInput, new File(['data'], 'photo.png', { type: 'image/png' }));

      // The attachment chip appears (an attachment alone can be sent).
      await waitFor(() => expect(screen.getByText('photo.png')).toBeInTheDocument());
      await user.click(screen.getByRole('button', { name: /send/i }));

      // Sent with the attachment, then restored after the rejection.
      await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('', [attachment]));
      await waitFor(() => expect(screen.getByText('photo.png')).toBeInTheDocument());
      expect(screen.getByText('Queue is full')).toBeInTheDocument();
    });
  });

  describe('stop', () => {
    const cancelled = (text: string) => [{ text, attachments: [] }];

    it('restores prompts the server pulled back when the agent had not read them', async () => {
      // Stop deletes the transcript bubble of a message the agent never read, so
      // the composer is the only copy left — it must not be dropped.
      const onInterrupt = vi.fn().mockResolvedValue(cancelled('unread message'));
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onInterrupt={onInterrupt} isRunning={true} />);

      await user.click(screen.getByRole('button', { name: /stop/i }));

      await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('unread message'));
    });

    it('keeps both the recalled prompt and text typed since, oldest first', async () => {
      const onInterrupt = vi.fn().mockResolvedValue(cancelled('unread message'));
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onInterrupt={onInterrupt} isRunning={true} />);

      await user.type(screen.getByRole('textbox'), 'something new');
      await user.click(screen.getByRole('button', { name: /stop/i }));

      await waitFor(() =>
        expect(screen.getByRole('textbox')).toHaveValue('unread message\n\nsomething new')
      );
    });

    it('restores the recalled attachments as composer chips', async () => {
      const onInterrupt = vi.fn().mockResolvedValue([
        {
          text: 'with a file',
          attachments: [{ name: 'notes.md', storedName: 'abcd1234-notes.md', path: '/w/notes.md' }],
        },
      ]);
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onInterrupt={onInterrupt} isRunning={true} />);

      await user.click(screen.getByRole('button', { name: /stop/i }));

      await waitFor(() => expect(screen.getByText('notes.md')).toBeInTheDocument());
    });

    it('surfaces an error when the stop itself fails', async () => {
      const onInterrupt = vi.fn().mockRejectedValue(new Error('Stop failed'));
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onInterrupt={onInterrupt} isRunning={true} />);

      await user.click(screen.getByRole('button', { name: /stop/i }));

      await waitFor(() => expect(screen.getByText('Stop failed')).toBeInTheDocument());
    });
  });

  describe('keyboard handling', () => {
    it('submits on Enter key', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} />);

      await user.type(screen.getByRole('textbox'), 'Test message{Enter}');

      expect(onSubmit).toHaveBeenCalledWith('Test message', undefined);
    });

    it('does not submit on Shift+Enter', async () => {
      const onSubmit = vi.fn();
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onSubmit={onSubmit} />);

      await user.type(screen.getByRole('textbox'), 'Line 1{Shift>}{Enter}{/Shift}Line 2');

      expect(onSubmit).not.toHaveBeenCalled();
      expect(screen.getByRole('textbox')).toHaveValue('Line 1\nLine 2');
    });
  });

  describe('interrupt behavior', () => {
    it('calls onInterrupt when Stop button is clicked', async () => {
      const onInterrupt = vi.fn();
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} onInterrupt={onInterrupt} isRunning={true} />);

      await user.click(screen.getByRole('button', { name: /stop/i }));

      expect(onInterrupt).toHaveBeenCalled();
    });

    it('does not call onInterrupt when button is disabled', async () => {
      const onInterrupt = vi.fn();
      const user = userEvent.setup();
      render(
        <PromptInput
          {...defaultProps}
          onInterrupt={onInterrupt}
          isRunning={true}
          isInterrupting={true}
        />
      );

      await user.click(screen.getByRole('button', { name: /stopping/i }));

      expect(screen.getByRole('button', { name: /stopping/i })).toBeDisabled();
      expect(onInterrupt).not.toHaveBeenCalled();
    });
  });

  describe('textarea behavior', () => {
    it('disables textarea when component is disabled', () => {
      render(<PromptInput {...defaultProps} disabled={true} />);

      expect(screen.getByRole('textbox')).toBeDisabled();
    });

    it('keeps textarea enabled when Claude is running (messages queue)', () => {
      render(<PromptInput {...defaultProps} isRunning={true} />);

      expect(screen.getByRole('textbox')).not.toBeDisabled();
    });

    it('allows typing when not disabled or running', async () => {
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} />);

      const textarea = screen.getByRole('textbox');
      await user.type(textarea, 'Hello');

      expect(textarea).toHaveValue('Hello');
    });
  });

  describe('shell command mode', () => {
    it('shows the shell indicator and a Run button once a leading ! is typed', async () => {
      const user = userEvent.setup();
      render(<PromptInput {...defaultProps} />);
      const textarea = screen.getByRole('textbox');

      await user.type(textarea, '!');
      expect(screen.getByText(/Shell command/)).toBeInTheDocument();
      // A bare ! has no command to run.
      expect(screen.getByRole('button', { name: 'Run' })).toBeDisabled();

      await user.type(textarea, 'ls');
      expect(screen.getByRole('button', { name: 'Run' })).toBeEnabled();

      await user.clear(textarea);
      await user.type(textarea, 'hi!');
      expect(screen.queryByText(/Shell command/)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    });
  });
});
