import React, { useState, useRef, useEffect, lazy, Suspense } from 'react';
import type { Message } from '../types';
import { sliceGraphemes } from '../services/crypto';

const EmojiPicker = lazy(() =>
  import('./EmojiPicker').then((m) => ({ default: m.EmojiPicker }))
);

interface MessageInputProps {
  onSendMessage: (content: string, options?: { ttlSeconds?: number; viewOnce?: boolean }) => Promise<void>;
  onSaveEdit?: (messageId: string, content: string) => Promise<void>;
  onTypingChange: (isTyping: boolean) => void;
  replyingTo?: Message | null;
  onCancelReply?: () => void;
  editingMessage?: Message | null;
  onCancelEdit?: () => void;
  disabled?: boolean;
}

const TTL_OPTIONS = [
  { label: 'Off', seconds: undefined },
  { label: '10s', seconds: 10 },
  { label: '30s', seconds: 30 },
  { label: '1m', seconds: 60 },
  { label: '5m', seconds: 300 },
  { label: '1h', seconds: 3600 },
] as const;

export const MessageInput: React.FC<MessageInputProps> = React.memo(({
  onSendMessage,
  onSaveEdit,
  onTypingChange,
  replyingTo = null,
  onCancelReply,
  editingMessage = null,
  onCancelEdit,
  disabled = false,
}) => {
  const [content, setContent] = useState(() => editingMessage?.content || '');
  const [isSending, setIsSending] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [ttlSeconds, setTtlSeconds] = useState<number | undefined>(undefined);
  const [viewOnce, setViewOnce] = useState(false);
  const [showTimerMenu, setShowTimerMenu] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const typingTimeoutRef = useRef<number | null>(null);
  const lastTypingEmitRef = useRef<number>(0);

  // Focus composer when entering edit mode or starting a reply
  useEffect(() => {
    if (editingMessage || replyingTo) {
      inputRef.current?.focus();
    }
  }, [editingMessage, replyingTo]);

  // Auto-grow textarea up to ~120px
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [content]);

  useEffect(() => {
    return () => {
      if (typingTimeoutRef.current) {
        window.clearTimeout(typingTimeoutRef.current);
      }
      if (lastTypingEmitRef.current > 0) {
        onTypingChange(false);
      }
    };
  }, [onTypingChange]);

  const handleInputChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setContent(e.target.value);
    setErrorMsg(null);

    if (editingMessage) return;

    const now = Date.now();
    if (now - lastTypingEmitRef.current >= 1200) {
      lastTypingEmitRef.current = now;
      onTypingChange(true);
    }
    if (typingTimeoutRef.current) {
      window.clearTimeout(typingTimeoutRef.current);
    }
    typingTimeoutRef.current = window.setTimeout(() => {
      lastTypingEmitRef.current = 0;
      onTypingChange(false);
    }, 1500);
  };

  const handleSend = async () => {
    const trimmed = content.trim();
    if (!trimmed || isSending || disabled) return;

    if (typingTimeoutRef.current) {
      window.clearTimeout(typingTimeoutRef.current);
    }
    if (lastTypingEmitRef.current > 0) {
      lastTypingEmitRef.current = 0;
      onTypingChange(false);
    }
    setShowEmojiPicker(false);

    try {
      setIsSending(true);
      if (editingMessage && onSaveEdit) {
        await onSaveEdit(editingMessage.id, trimmed);
        setContent('');
        onCancelEdit?.();
      } else {
        await onSendMessage(trimmed, {
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          ...(viewOnce ? { viewOnce: true } : {}),
        });
        setContent('');
        setViewOnce(false);
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to send message');
    } finally {
      setIsSending(false);
      inputRef.current?.focus();
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    } else if (e.key === 'Escape') {
      if (editingMessage) {
        setContent('');
        onCancelEdit?.();
      } else if (replyingTo) {
        onCancelReply?.();
      }
    }
  };

  // Insert Unicode emoji at current cursor/selection position
  const insertEmoji = (emoji: string) => {
    const el = inputRef.current;
    if (!el) {
      setContent((prev) => prev + emoji);
      return;
    }
    const start = el.selectionStart ?? content.length;
    const end = el.selectionEnd ?? content.length;
    const next = content.slice(0, start) + emoji + content.slice(end);
    setContent(next);
    requestAnimationFrame(() => {
      const cursor = start + emoji.length;
      el.focus();
      el.setSelectionRange(cursor, cursor);
    });
  };

  const hasText = content.trim().length > 0;

  return (
    <div className="p-2.5 sm:p-3 bg-surface border-t border-outline-variant/50 flex flex-col z-20 flex-shrink-0 relative">
      {/* Error warning */}
      {errorMsg && (
        <div className="mb-2 px-3 py-1.5 rounded-xl bg-error-container text-on-error-container text-xs font-medium flex items-center gap-1.5 animate-fade-in shadow-xs">
          <span className="material-symbols-outlined text-[16px]">error</span>
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Reply / Edit Banner */}
      {(replyingTo || editingMessage) && (
        <div className="mb-2 px-3 py-1.5 rounded-xl bg-surface-container border-l-2 border-primary flex items-center justify-between gap-2 text-xs animate-fade-in">
          <div className="min-w-0 flex-1">
            <span className="font-semibold text-primary block">
              {editingMessage ? 'Editing message' : `Replying to ${replyingTo?.nickname}`}
            </span>
            <span className="font-emoji text-on-surface-variant truncate block">
              {sliceGraphemes((editingMessage || replyingTo)?.content || '', 60)}
            </span>
          </div>
          <button
            type="button"
            onClick={() => {
              if (editingMessage) {
                setContent('');
                onCancelEdit?.();
              } else {
                onCancelReply?.();
              }
            }}
            aria-label={editingMessage ? 'Cancel edit' : 'Cancel reply'}
            className="w-6 h-6 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container-high flex-shrink-0"
          >
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>
        </div>
      )}

      {/* Full searchable Unicode Emoji Picker (lazy-loaded) */}
      {showEmojiPicker && (
        <div className="absolute bottom-16 left-2 sm:left-3 z-40">
          <Suspense
            fallback={
              <div className="w-64 h-40 rounded-2xl bg-surface border border-outline-variant/60 shadow-xl flex items-center justify-center text-xs text-on-surface-variant">
                Loading emojis…
              </div>
            }
          >
            <EmojiPicker
              onSelect={insertEmoji}
              onClose={() => setShowEmojiPicker(false)}
            />
          </Suspense>
        </div>
      )}

      {/* Disappearing TTL menu */}
      {showTimerMenu && !editingMessage && (
        <div className="mb-2 px-2 py-1.5 rounded-xl bg-surface-container flex items-center gap-1 flex-wrap text-xs animate-fade-in">
          <span className="text-[11px] text-on-surface-variant font-medium mr-1">Auto-delete:</span>
          {TTL_OPTIONS.map((opt) => (
            <button
              key={opt.label}
              type="button"
              onClick={() => {
                setTtlSeconds(opt.seconds);
                setShowTimerMenu(false);
              }}
              className={`px-2 py-0.5 rounded-full text-[11px] font-semibold transition-colors ${
                ttlSeconds === opt.seconds
                  ? 'bg-primary text-white'
                  : 'bg-surface text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}

      {/* Main Composer Bar */}
      <form
        className="flex items-end gap-1.5 sm:gap-2 max-w-4xl mx-auto w-full"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSend();
        }}
      >
        {/* Emoji Picker Button */}
        <button
          type="button"
          onClick={() => setShowEmojiPicker((prev) => !prev)}
          className="w-9 h-9 rounded-full flex items-center justify-center text-on-surface-variant hover:text-on-surface hover:bg-surface-container transition-colors flex-shrink-0"
          title="Insert Emoji"
          aria-label="Insert Emoji"
        >
          <span className="material-symbols-outlined text-[22px]">sentiment_satisfied</span>
        </button>

        {/* Disappearing Timer Button */}
        {!editingMessage && (
          <button
            type="button"
            onClick={() => setShowTimerMenu((prev) => !prev)}
            className={`h-9 rounded-full flex items-center justify-center gap-0.5 px-1.5 transition-colors flex-shrink-0 ${
              ttlSeconds !== undefined
                ? 'bg-primary/15 text-primary'
                : 'text-on-surface-variant hover:text-on-surface hover:bg-surface-container'
            }`}
            title="Disappearing message timer"
            aria-label="Disappearing message timer"
          >
            <span className="material-symbols-outlined text-[19px]">timer</span>
            {ttlSeconds !== undefined && (
              <span className="text-[10px] font-bold font-mono">
                {TTL_OPTIONS.find((o) => o.seconds === ttlSeconds)?.label}
              </span>
            )}
          </button>
        )}

        {/* One-Time View Toggle */}
        {!editingMessage && (
          <button
            type="button"
            onClick={() => setViewOnce((prev) => !prev)}
            className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors flex-shrink-0 ${
              viewOnce
                ? 'bg-amber-500/20 text-amber-600 dark:text-amber-400'
                : 'text-on-surface-variant hover:text-on-surface hover:bg-surface-container'
            }`}
            title={viewOnce ? 'One-time view enabled' : 'Send as one-time-view message'}
            aria-label="Toggle one-time-view message"
          >
            <span className="material-symbols-outlined text-[19px]">
              {viewOnce ? 'visibility_off' : 'looks_one'}
            </span>
          </button>
        )}

        {/* Rounded Auto-Growing Textarea Pill */}
        <div className="flex-1 bg-[#f0f2f5] dark:bg-[#262626] rounded-3xl px-4 py-2 flex items-center focus-within:ring-2 focus-within:ring-primary/40 transition-all">
          <textarea
            ref={inputRef}
            rows={1}
            value={content}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            disabled={disabled || isSending}
            autoComplete="off"
            placeholder={editingMessage ? 'Edit message…' : 'Message…'}
            maxLength={2000}
            className="font-emoji w-full bg-transparent border-none outline-none text-sm sm:text-[15px] leading-snug text-on-surface placeholder:text-on-surface-variant/60 resize-none max-h-[120px] overflow-y-auto"
          />
        </div>

        {/* Circular Send / Save Button */}
        <button
          type="submit"
          disabled={!hasText || isSending || disabled}
          aria-label={editingMessage ? 'Save edit' : 'Send Message'}
          className={`w-9 h-9 rounded-full flex items-center justify-center transition-all flex-shrink-0 ${
            hasText
              ? 'bg-primary text-white hover:bg-[#0073e6] shadow-xs active:scale-95 cursor-pointer'
              : 'text-on-surface-variant/40 cursor-default'
          }`}
        >
          {isSending ? (
            <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
          ) : (
            <span
              className="material-symbols-outlined text-[20px]"
              style={hasText ? { fontVariationSettings: "'FILL' 1" } : undefined}
            >
              {editingMessage ? 'check' : 'send'}
            </span>
          )}
        </button>
      </form>
    </div>
  );
});
