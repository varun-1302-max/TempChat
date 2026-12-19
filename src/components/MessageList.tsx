import React, { useEffect, useRef, useState, useLayoutEffect, lazy, Suspense } from 'react';
import type { Message, Participant, TypingUser } from '../types';

const EmojiPicker = lazy(() =>
  import('./EmojiPicker').then((m) => ({ default: m.EmojiPicker }))
);

interface MessageListProps {
  messages: Message[];
  currentParticipant: Participant;
  typingUsers: TypingUser[];
  isLoadingHistory?: boolean;
  historyError?: string | null;
  hasMoreHistory?: boolean;
  isLoadingMore?: boolean;
  searchQuery?: string;
  revealedViewOnce?: Record<string, string>;
  onRevealViewOnce?: (msg: Message) => void;
  onHideViewOnce?: (messageId: string) => void;
  onLoadMore?: () => void;
  onRetryLoadHistory?: () => void;
  onRetryMessage?: (msg: Message) => void;
  onDismissMessage?: (msg: Message) => void;
  onReplyMessage?: (msg: Message) => void;
  onEditMessage?: (msg: Message) => void;
  onDeleteMessage?: (msg: Message) => void;
  onToggleReaction?: (msg: Message, emoji: string) => void;
  onCopyMessage?: (content: string) => void;
  onOpenShareModal: () => void;
}

const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🔥'];

const NICKNAME_COLORS = [
  'text-blue-600 dark:text-blue-400',
  'text-purple-600 dark:text-purple-400',
  'text-emerald-600 dark:text-emerald-400',
  'text-amber-600 dark:text-amber-400',
  'text-rose-600 dark:text-rose-400',
  'text-indigo-600 dark:text-indigo-400',
];

function getNicknameColor(nick: string): string {
  let hash = 0;
  for (let i = 0; i < nick.length; i++) {
    hash = nick.charCodeAt(i) + ((hash << 5) - hash);
  }
  return NICKNAME_COLORS[Math.abs(hash) % NICKNAME_COLORS.length];
}

function formatTime(isoStr: string): string {
  try {
    return new Date(isoStr).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function formatFullTimestamp(isoStr: string): string {
  try {
    return new Date(isoStr).toLocaleString();
  } catch {
    return isoStr;
  }
}

function formatDateSeparator(isoStr: string): string {
  try {
    const d = new Date(isoStr);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const target = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const diffDays = Math.round((today.getTime() - target.getTime()) / 86_400_000);
    if (diffDays === 0) return 'Today';
    if (diffDays === 1) return 'Yesterday';
    return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

function formatTypingLabel(users: TypingUser[]): string {
  const names = users.map((u) => u.nickname);
  if (names.length === 1) return `${names[0]} is typing…`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are typing…`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more are typing…`;
}

export const MessageList: React.FC<MessageListProps> = React.memo(({
  messages,
  currentParticipant,
  typingUsers,
  isLoadingHistory = false,
  historyError = null,
  hasMoreHistory = false,
  isLoadingMore = false,
  searchQuery = '',
  revealedViewOnce = {},
  onRevealViewOnce,
  onHideViewOnce,
  onLoadMore,
  onRetryLoadHistory,
  onRetryMessage,
  onDismissMessage,
  onReplyMessage,
  onEditMessage,
  onDeleteMessage,
  onToggleReaction,
  onCopyMessage,
  onOpenShareModal,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const prevScrollHeightRef = useRef<number | null>(null);
  const prevLastMsgIdRef = useRef<string>('');

  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [activeActionMsgId, setActiveActionMsgId] = useState<string | null>(null);
  const [reactPickerMsgId, setReactPickerMsgId] = useState<string | null>(null);

  const otherTypingUsers = typingUsers.filter(
    (u) => u.participantId !== currentParticipant.id
  );
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const visibleMessages = normalizedSearch
    ? messages.filter(
        (m) =>
          !m.is_system &&
          !m.deleted_at &&
          (m.content.toLowerCase().includes(normalizedSearch) ||
            m.nickname.toLowerCase().includes(normalizedSearch))
      )
    : messages;

  const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : '';
  const hasTyping = otherTypingUsers.length > 0;

  // Preserve scroll position when prepending earlier history pages
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el || prevScrollHeightRef.current === null) return;
    const diff = el.scrollHeight - prevScrollHeightRef.current;
    if (diff > 0) {
      el.scrollTop += diff;
    }
    prevScrollHeightRef.current = null;
  }, [messages.length]);

  // Auto-scroll only when near bottom; otherwise bump unread badge
  useEffect(() => {
    if (!lastMessageId) return;
    const isNewTail = lastMessageId !== prevLastMsgIdRef.current;
    prevLastMsgIdRef.current = lastMessageId;

    if (isNearBottomRef.current) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    } else if (isNewTail) {
      setUnreadCount((c) => c + 1);
    }
  }, [lastMessageId, hasTyping]);

  const handleScroll = () => {
    if (!containerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = containerRef.current;
    const isUp = scrollHeight - scrollTop - clientHeight > 100;
    isNearBottomRef.current = !isUp;
    setShowScrollBottom((prev) => (prev === isUp ? prev : isUp));
    if (!isUp) {
      setUnreadCount(0);
    }
  };

  const scrollToBottom = () => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    setUnreadCount(0);
  };

  const handleLoadMoreClick = () => {
    if (containerRef.current) {
      prevScrollHeightRef.current = containerRef.current.scrollHeight;
    }
    onLoadMore?.();
  };

  const renderReactions = (msg: Message, isSelf: boolean) => {
    if (!msg.reactions || Object.keys(msg.reactions).length === 0) return null;
    return (
      <div className={`flex flex-wrap gap-1 mt-1 ${isSelf ? 'justify-end' : 'justify-start'}`}>
        {Object.entries(msg.reactions).map(([emoji, users]) => {
          const reacted = users.includes(currentParticipant.id);
          return (
            <button
              key={emoji}
              type="button"
              onClick={() => onToggleReaction?.(msg, emoji)}
              className={`font-emoji inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs border transition-colors ${
                reacted
                  ? 'bg-primary/15 border-primary/50 text-primary font-semibold'
                  : 'bg-surface-container border-outline-variant/60 text-on-surface hover:bg-surface-container-high'
              }`}
            >
              <span>{emoji}</span>
              <span className="text-[11px] font-sans">{users.length}</span>
            </button>
          );
        })}
      </div>
    );
  };

  const renderActions = (msg: Message, isSelf: boolean) => {
    if (msg.is_system || msg.deleted_at || msg.view_once || msg.status === 'sending' || msg.status === 'failed') {
      return null;
    }
    const isOpen = activeActionMsgId === msg.id || reactPickerMsgId === msg.id;

    return (
      <div
        className={`relative flex items-center gap-0.5 transition-opacity ${
          isOpen ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
        }`}
      >
        <button
          type="button"
          onClick={() => {
            setReactPickerMsgId(null);
            setActiveActionMsgId(activeActionMsgId === msg.id ? null : msg.id);
          }}
          title="React"
          aria-label="React to message"
          className="w-7 h-7 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container hover:text-on-surface"
        >
          <span className="material-symbols-outlined text-[16px]">add_reaction</span>
        </button>
        {onReplyMessage && (
          <button
            type="button"
            onClick={() => {
              setActiveActionMsgId(null);
              onReplyMessage(msg);
            }}
            title="Reply"
            aria-label="Reply to message"
            className="w-7 h-7 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container hover:text-on-surface"
          >
            <span className="material-symbols-outlined text-[16px]">reply</span>
          </button>
        )}
        {onCopyMessage && (
          <button
            type="button"
            onClick={() => {
              setActiveActionMsgId(null);
              onCopyMessage(msg.content);
            }}
            title="Copy"
            aria-label="Copy message"
            className="w-7 h-7 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container hover:text-on-surface"
          >
            <span className="material-symbols-outlined text-[15px]">content_copy</span>
          </button>
        )}
        {isSelf && onEditMessage && (
          <button
            type="button"
            onClick={() => {
              setActiveActionMsgId(null);
              onEditMessage(msg);
            }}
            title="Edit"
            aria-label="Edit message"
            className="w-7 h-7 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container hover:text-on-surface"
          >
            <span className="material-symbols-outlined text-[15px]">edit</span>
          </button>
        )}
        {isSelf && onDeleteMessage && (
          <button
            type="button"
            onClick={() => {
              setActiveActionMsgId(null);
              onDeleteMessage(msg);
            }}
            title="Delete"
            aria-label="Delete message"
            className="w-7 h-7 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/30"
          >
            <span className="material-symbols-outlined text-[15px]">delete</span>
          </button>
        )}

        {/* Quick reaction bar + "+" button opening full Unicode picker */}
        {activeActionMsgId === msg.id && reactPickerMsgId !== msg.id && (
          <div
            className={`absolute bottom-8 z-30 bg-surface border border-outline-variant/70 rounded-full px-1.5 py-1 shadow-lg flex items-center gap-0.5 animate-pop-in ${
              isSelf ? 'right-0' : 'left-0'
            }`}
          >
            {QUICK_REACTIONS.map((emoji) => (
              <button
                key={emoji}
                type="button"
                onClick={() => {
                  onToggleReaction?.(msg, emoji);
                  setActiveActionMsgId(null);
                }}
                className="font-emoji w-7 h-7 rounded-full hover:bg-surface-container flex items-center justify-center text-base transition-transform hover:scale-110"
              >
                {emoji}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setReactPickerMsgId(msg.id)}
              title="More emojis"
              aria-label="Open full emoji picker"
              className="w-7 h-7 rounded-full hover:bg-surface-container flex items-center justify-center text-on-surface-variant"
            >
              <span className="material-symbols-outlined text-[16px]">add</span>
            </button>
          </div>
        )}

        {reactPickerMsgId === msg.id && (
          <div
            className={`fixed sm:absolute bottom-16 sm:bottom-8 z-40 ${
              isSelf ? 'right-4 sm:right-0' : 'left-4 sm:left-0'
            }`}
          >
            <Suspense
              fallback={
                <div className="w-60 h-32 rounded-2xl bg-surface border border-outline-variant shadow-xl flex items-center justify-center text-xs text-on-surface-variant">
                  Loading emojis…
                </div>
              }
            >
              <EmojiPicker
                onSelect={(emoji) => {
                  onToggleReaction?.(msg, emoji);
                  setReactPickerMsgId(null);
                  setActiveActionMsgId(null);
                }}
                onClose={() => {
                  setReactPickerMsgId(null);
                  setActiveActionMsgId(null);
                }}
              />
            </Suspense>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="relative flex-1 flex flex-col min-h-0 bg-surface">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 flex flex-col gap-2.5"
      >
        {/* Subtle Disappearing Notice Pill */}
        <div className="flex justify-center my-2">
          <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-surface-container text-on-surface-variant text-[11px] font-medium shadow-2xs text-center">
            <span className="material-symbols-outlined text-[14px]">lock</span>
            <span>Messages disappear when the room timer ends. Zero logs kept.</span>
          </div>
        </div>

        {/* Load Earlier Pagination Button */}
        {hasMoreHistory && !normalizedSearch && (
          <div className="flex justify-center my-1">
            <button
              type="button"
              disabled={isLoadingMore}
              onClick={handleLoadMoreClick}
              className="px-3.5 py-1.5 rounded-full bg-surface-container hover:bg-surface-container-high text-xs font-medium text-on-surface-variant transition-colors disabled:opacity-60"
            >
              {isLoadingMore ? 'Loading earlier…' : 'Load earlier messages'}
            </button>
          </div>
        )}

        {/* Loading state */}
        {isLoadingHistory && messages.length === 0 && (
          <div className="flex flex-col items-center justify-center my-auto py-12 text-center gap-2 text-on-surface-variant">
            <div className="w-6 h-6 border-2 border-primary/30 border-t-primary rounded-full animate-spin" />
            <span className="text-xs font-medium">Loading messages…</span>
          </div>
        )}

        {/* History load error state */}
        {!isLoadingHistory && historyError && messages.length === 0 && (
          <div className="flex flex-col items-center justify-center my-auto py-12 text-center gap-3">
            <span className="material-symbols-outlined text-[28px] text-rose-500">error</span>
            <p className="text-xs text-on-surface-variant max-w-xs">{historyError}</p>
            {onRetryLoadHistory && (
              <button
                type="button"
                onClick={onRetryLoadHistory}
                className="px-4 py-1.5 rounded-full bg-primary text-white text-xs font-semibold hover:bg-[#0073e6] transition-colors"
              >
                Retry
              </button>
            )}
          </div>
        )}

        {/* Empty state */}
        {!isLoadingHistory && !historyError && visibleMessages.length === 0 && (
          <div className="flex flex-col items-center justify-center my-auto py-12 text-center animate-fade-in">
            <div className="w-14 h-14 rounded-full bg-primary/10 text-primary flex items-center justify-center mb-3">
              <span className="material-symbols-outlined text-[28px]">
                {normalizedSearch ? 'search_off' : 'chat_bubble_outline'}
              </span>
            </div>
            <h4 className="text-base font-bold text-on-surface">
              {normalizedSearch ? 'No Matching Messages' : 'No Messages Yet'}
            </h4>
            <p className="text-xs text-on-surface-variant max-w-xs mt-1 mb-4">
              {normalizedSearch
                ? 'Try a different keyword or clear your search.'
                : 'Say hello or share the link with a friend to start chatting.'}
            </p>
            {!normalizedSearch && (
              <button
                type="button"
                onClick={onOpenShareModal}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-primary text-white text-xs font-semibold hover:bg-[#0073e6] transition-all shadow-xs"
              >
                <span className="material-symbols-outlined text-[16px]">share</span>
                <span>Share Invite Link</span>
              </button>
            )}
          </div>
        )}

        {/* Messages Feed */}
        {visibleMessages.map((msg, idx) => {
          const dateLabel = formatDateSeparator(msg.created_at);
          let prevDateLabel = '';
          for (let j = idx - 1; j >= 0; j--) {
            if (!visibleMessages[j].is_system) {
              prevDateLabel = formatDateSeparator(visibleMessages[j].created_at);
              break;
            }
          }
          const showDate = Boolean(dateLabel) && dateLabel !== prevDateLabel && !msg.is_system;

          if (msg.is_system) {
            return (
              <div key={msg.id} className="flex justify-center my-1.5">
                <span className="px-3 py-1 rounded-full bg-surface-container text-on-surface-variant text-[11px] font-medium">
                  {msg.content}
                </span>
              </div>
            );
          }

          const isSelf = msg.participant_id === currentParticipant.id;
          const isDeleted = Boolean(msg.deleted_at);

          return (
            <React.Fragment key={msg.id}>
              {showDate && (
                <div className="flex justify-center my-2">
                  <span className="px-2.5 py-0.5 rounded-full bg-surface-container text-on-surface-variant text-[10px] font-semibold uppercase tracking-wide">
                    {dateLabel}
                  </span>
                </div>
              )}

              {isSelf ? (
                <div className="flex items-end justify-end gap-1.5 max-w-[90%] sm:max-w-lg self-end group transition-all">
                  {renderActions(msg, true)}
                  <div
                    className="flex flex-col items-end min-w-0"
                    onClick={() => {
                      if (!isDeleted) {
                        setActiveActionMsgId((prev) => (prev === msg.id ? null : msg.id));
                      }
                    }}
                  >
                    <div
                      className={`px-4 py-2.5 rounded-2xl rounded-tr-xs shadow-xs break-words max-w-full ${
                        isDeleted
                          ? 'bg-surface-container text-on-surface-variant italic'
                          : 'bg-primary text-white'
                      }`}
                    >
                      {msg.reply_to_preview && !isDeleted && (
                        <div className="mb-1.5 px-2.5 py-1 rounded-lg bg-black/15 border-l-2 border-white/70 text-[11px] leading-snug">
                          <span className="font-semibold block">{msg.reply_to_preview.nickname}</span>
                          <span className="font-emoji opacity-90 break-words">{msg.reply_to_preview.content}</span>
                        </div>
                      )}
                      <p className="font-emoji text-sm sm:text-[15px] leading-relaxed whitespace-pre-wrap">
                        {msg.view_once
                          ? msg.viewed_at || isDeleted
                            ? 'One-time message viewed'
                            : 'One-time message sent'
                          : isDeleted
                          ? 'This message was deleted'
                          : msg.content}
                      </p>
                    </div>
                    {renderReactions(msg, true)}
                    <div className="flex items-center gap-1 mt-1 pr-1 text-[11px] text-on-surface-variant">
                      {msg.expires_at && !isDeleted && (
                        <span className="material-symbols-outlined text-[13px] text-amber-500" title={`Disappears at ${formatFullTimestamp(msg.expires_at)}`}>
                          timer
                        </span>
                      )}
                      {msg.edited_at && !isDeleted && (
                        <span className="text-[10px] opacity-80">edited</span>
                      )}
                      <span title={formatFullTimestamp(msg.created_at)}>{formatTime(msg.created_at)}</span>
                      {!isDeleted && (
                        msg.status === 'sending' ? (
                          <span className="material-symbols-outlined text-[14px] text-on-surface-variant/70" title="Sending">
                            schedule
                          </span>
                        ) : msg.status === 'failed' ? (
                          <span className="inline-flex items-center gap-1 text-rose-500 font-medium">
                            <span className="material-symbols-outlined text-[14px]" title="Failed to send">
                              error
                            </span>
                            {onRetryMessage && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onRetryMessage(msg);
                                }}
                                className="underline hover:opacity-80"
                              >
                                Retry
                              </button>
                            )}
                            {onDismissMessage && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onDismissMessage(msg);
                                }}
                                className="text-on-surface-variant hover:text-on-surface ml-0.5"
                                aria-label="Dismiss failed message"
                              >
                                ×
                              </button>
                            )}
                          </span>
                        ) : msg.status === 'delivered' ? (
                          <span
                            className="material-symbols-outlined text-[14px] text-primary"
                            style={{ fontVariationSettings: "'FILL' 1" }}
                            title="Delivered"
                          >
                            done_all
                          </span>
                        ) : (
                          <span
                            className="material-symbols-outlined text-[14px] text-on-surface-variant"
                            title="Sent"
                          >
                            done
                          </span>
                        )
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex items-end gap-1.5 max-w-[90%] sm:max-w-lg self-start group transition-all">
                  <div
                    className="flex flex-col items-start min-w-0"
                    onClick={() => {
                      if (!isDeleted) {
                        setActiveActionMsgId((prev) => (prev === msg.id ? null : msg.id));
                      }
                    }}
                  >
                    <span className={`text-[11px] font-semibold mb-0.5 ml-1 ${getNicknameColor(msg.nickname || 'A')}`}>
                      {msg.nickname}
                    </span>
                    <div
                      className={`px-4 py-2.5 rounded-2xl rounded-tl-xs shadow-xs break-words max-w-full ${
                        isDeleted
                          ? 'bg-surface-container text-on-surface-variant italic'
                          : 'bg-[#f0f2f5] dark:bg-[#262626] text-[#050505] dark:text-[#f3f4f6]'
                      }`}
                    >
                      {msg.reply_to_preview && !isDeleted && (
                        <div className="mb-1.5 px-2.5 py-1 rounded-lg bg-black/5 dark:bg-white/10 border-l-2 border-primary text-[11px] leading-snug">
                          <span className="font-semibold text-primary block">{msg.reply_to_preview.nickname}</span>
                          <span className="font-emoji opacity-80 break-words">{msg.reply_to_preview.content}</span>
                        </div>
                      )}
                      {msg.view_once ? (
                        revealedViewOnce[msg.id] ? (
                          <div className="flex flex-col gap-1.5">
                            <p className="font-emoji text-sm sm:text-[15px] leading-relaxed whitespace-pre-wrap">
                              {revealedViewOnce[msg.id]}
                            </p>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                onHideViewOnce?.(msg.id);
                              }}
                              className="self-start text-[10px] font-semibold text-amber-600 dark:text-amber-400 underline"
                            >
                              Hide (consumed)
                            </button>
                          </div>
                        ) : msg.viewed_at || isDeleted ? (
                          <p className="text-sm italic text-on-surface-variant">
                            One-time message viewed
                          </p>
                        ) : (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              onRevealViewOnce?.(msg);
                            }}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-500/20 text-amber-700 dark:text-amber-300 text-xs font-semibold hover:bg-amber-500/30 transition-colors"
                          >
                            <span className="material-symbols-outlined text-[16px]">looks_one</span>
                            <span>Tap to view once</span>
                          </button>
                        )
                      ) : (
                        <p className="font-emoji text-sm sm:text-[15px] leading-relaxed whitespace-pre-wrap">
                          {isDeleted ? 'This message was deleted' : msg.content}
                        </p>
                      )}
                    </div>
                    {renderReactions(msg, false)}
                    <div className="flex items-center gap-1 mt-1 ml-1 text-[11px] text-on-surface-variant">
                      {msg.expires_at && !isDeleted && (
                        <span className="material-symbols-outlined text-[13px] text-amber-500" title={`Disappears at ${formatFullTimestamp(msg.expires_at)}`}>
                          timer
                        </span>
                      )}
                      <span title={formatFullTimestamp(msg.created_at)}>{formatTime(msg.created_at)}</span>
                      {msg.edited_at && !isDeleted && (
                        <span className="text-[10px] opacity-80">edited</span>
                      )}
                    </div>
                  </div>
                  {renderActions(msg, false)}
                </div>
              )}
            </React.Fragment>
          );
        })}

        {/* Real-time Typing Indicator */}
        {otherTypingUsers.length > 0 && (
          <div className="flex items-center gap-2 animate-fade-in self-start ml-1 mt-1">
            <div className="bg-[#f0f2f5] dark:bg-[#262626] px-3.5 py-2.5 rounded-full flex items-center gap-1.5 shadow-xs">
              <span className="w-2 h-2 rounded-full bg-on-surface-variant/70 animate-bounce" style={{ animationDelay: '0s' }} />
              <span className="w-2 h-2 rounded-full bg-on-surface-variant/70 animate-bounce" style={{ animationDelay: '0.15s' }} />
              <span className="w-2 h-2 rounded-full bg-on-surface-variant/70 animate-bounce" style={{ animationDelay: '0.3s' }} />
            </div>
            <span className="text-xs text-on-surface-variant">
              {formatTypingLabel(otherTypingUsers)}
            </span>
          </div>
        )}

        <div ref={bottomRef} />
      </div>

      {/* Floating Scroll to Bottom Button with Unread Counter */}
      {showScrollBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute bottom-4 right-5 w-9 h-9 rounded-full bg-surface text-on-surface border border-outline-variant shadow-md hover:shadow-lg transition-transform hover:scale-105 flex items-center justify-center animate-fade-in z-10"
          aria-label="Scroll to bottom"
        >
          <span className="material-symbols-outlined text-[18px]">arrow_downward</span>
          {unreadCount > 0 && (
            <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-primary text-white text-[10px] font-bold flex items-center justify-center">
              {unreadCount > 99 ? '99+' : unreadCount}
            </span>
          )}
        </button>
      )}
    </div>
  );
});
