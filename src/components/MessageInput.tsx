import React, { useState, useRef, useEffect, lazy, Suspense } from 'react';
import type { Message } from '../types';
import { sliceGraphemes } from '../services/crypto';

const EmojiPicker = lazy(() =>
  import('./EmojiPicker').then((m) => ({ default: m.EmojiPicker }))
);

interface MessageInputProps {
  onSendMessage: (content: string, options?: { ttlSeconds?: number; viewOnce?: boolean }) => Promise<void>;
  onSendFile?: (file: File) => void;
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
  onSendFile,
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
  const fileInputRef = useRef<HTMLInputElement>(null);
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
    <div className="px-3 sm:px-5 pb-3 pt-2 bg-transparent flex flex-col z-20 flex-shrink-0 relative">
      {/* Error warning */}
      {errorMsg && (
        <div className="mb-2 px-3 py-1.5 rounded-full bg-rose-500/20 backdrop-blur-md border border-rose-400/30 text-rose-100 text-xs font-medium flex items-center gap-1.5 animate-fade-in">
          <span className="material-symbols-outlined text-[16px]">error</span>
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Reply / Edit Banner */}
      {(replyingTo || editingMessage) && (
        <div className="mb-2 px-3.5 py-1.5 rounded-2xl bg-black/45 backdrop-blur-xl border border-white/15 flex items-center justify-between gap-2 text-xs animate-fade-in">
          <div className="min-w-0 flex-1">
            <span className="font-semibold text-[#38bdf8] block">
              {editingMessage ? 'Editing message' : `Replying to ${replyingTo?.nickname}`}
            </span>
            <span className="font-emoji text-white/75 truncate block">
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
            className="w-6 h-6 rounded-full flex items-center justify-center text-white/70 hover:bg-white/15 flex-shrink-0"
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
        <div className="mb-2 px-3 py-1.5 rounded-full bg-black/45 backdrop-blur-xl border border-white/15 flex items-center gap-1.5 flex-wrap text-xs animate-fade-in self-end">
          <span className="text-[11px] text-white/75 font-medium mr-1">Auto-delete:</span>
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
                  ? 'bg-[#0095f6] text-white'
                  : 'bg-white/10 text-white/80 hover:bg-white/20'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      )}

      {/* Instagram DM Floating Pill Chat Bar */}
      <form
        className="flex items-end gap-1.5 sm:gap-2 max-w-4xl mx-auto w-full px-1.5 py-1.5 rounded-full bg-white/85 dark:bg-black/35 backdrop-blur-2xl border border-black/10 dark:border-white/18 shadow-lg focus-within:border-[#0095f6]/60 dark:focus-within:border-[#38bdf8]/60 transition-all"
        onSubmit={(e) => {
          e.preventDefault();
          void handleSend();
        }}
      >
        {/* Left Gradient Circle: P2P File Share Button (Instagram Camera slot, up to 100 MB) */}
        {!editingMessage && onSendFile && (
          <>
            <input
              ref={fileInputRef}
              type="file"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (!file) return;
                if (file.size > 100 * 1024 * 1024) {
                  setErrorMsg('File exceeds the 100 MB limit.');
                  return;
                }
                setErrorMsg(null);
                onSendFile(file);
              }}
            />
            <button
              type="button"
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
              className="w-9 h-9 rounded-full flex items-center justify-center bg-gradient-to-tr from-[#0095f6] to-[#6366f1] text-white shadow-sm hover:brightness-110 active:scale-95 transition-all flex-shrink-0 disabled:opacity-50"
              title="Share file P2P (max 100 MB)"
              aria-label="Share file (max 100 MB)"
            >
              <span className="material-symbols-outlined text-[19px]">attach_file</span>
            </button>
          </>
        )}

        {/* Center Auto-Growing Input */}
        <div className="flex-1 px-2 py-1.5 flex items-center min-w-0">
          <textarea
            ref={inputRef}
            rows={1}
            value={content}
            onChange={handleInputChange}
            onKeyDown={handleKeyDown}
            disabled={disabled || isSending}
            autoComplete="off"
            placeholder={editingMessage ? 'Edit message…' : 'Message...'}
            maxLength={2000}
            className="font-emoji w-full bg-transparent border-none outline-none text-sm sm:text-[15px] leading-snug text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-white/55 resize-none max-h-[120px] overflow-y-auto"
          />
        </div>

        {/* Right Inline Icons inside the Pill */}
        {!hasText && (
          <>
            {!editingMessage && (
              <button
                type="button"
                onClick={() => setShowTimerMenu((prev) => !prev)}
                className={`h-9 rounded-full flex items-center justify-center gap-0.5 px-1.5 transition-colors flex-shrink-0 ${
                  ttlSeconds !== undefined
                    ? 'bg-[#0095f6]/15 text-[#0077cc] dark:bg-[#0095f6]/25 dark:text-[#38bdf8]'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-black/5 dark:text-white/80 dark:hover:text-white dark:hover:bg-white/10'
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

            {!editingMessage && (
              <button
                type="button"
                onClick={() => setViewOnce((prev) => !prev)}
                className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors flex-shrink-0 ${
                  viewOnce
                    ? 'bg-amber-400/25 text-amber-700 dark:text-amber-300'
                    : 'text-slate-600 hover:text-slate-900 hover:bg-black/5 dark:text-white/80 dark:hover:text-white dark:hover:bg-white/10'
                }`}
                title={viewOnce ? 'One-time view enabled' : 'Send as one-time-view message'}
                aria-label="Toggle one-time-view message"
              >
                <span className="material-symbols-outlined text-[19px]">
                  {viewOnce ? 'visibility_off' : 'looks_one'}
                </span>
              </button>
            )}

            <button
              type="button"
              onClick={() => setShowEmojiPicker((prev) => !prev)}
              className="w-9 h-9 rounded-full flex items-center justify-center text-slate-600 hover:text-slate-900 hover:bg-black/5 dark:text-white/80 dark:hover:text-white dark:hover:bg-white/10 transition-colors flex-shrink-0"
              title="Insert Emoji"
              aria-label="Insert Emoji"
            >
              <span className="material-symbols-outlined text-[21px]">sentiment_satisfied</span>
            </button>
          </>
        )}

        {/* Instagram-style bold Send / Save button inside the pill */}
        {hasText && (
          <button
            type="submit"
            disabled={isSending || disabled}
            aria-label={editingMessage ? 'Save edit' : 'Send Message'}
            className="h-9 px-3.5 rounded-full flex items-center justify-center text-sm font-bold text-[#0095f6] dark:text-[#38bdf8] hover:text-white hover:bg-[#0095f6] transition-all flex-shrink-0 active:scale-95 cursor-pointer"
          >
            {isSending ? (
              <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
            ) : editingMessage ? (
              'Save'
            ) : (
              'Send'
            )}
          </button>
        )}
      </form>
    </div>
  );
});
