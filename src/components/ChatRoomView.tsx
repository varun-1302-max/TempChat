import React, { useState, useEffect, useCallback, useRef, useMemo, lazy, Suspense } from 'react';
import type { Room, Participant, Message, TypingUser } from '../types';
import { MessageList } from './MessageList';
import { MessageInput } from './MessageInput';
import { ChatService, type ConnectionStatus } from '../services/chatService';
import { P2PFileTransferManager, formatFileSize, type FileTransferItem } from '../services/p2pFileTransfer';
import { formatTimeRemaining, generateUuid } from '../services/crypto';
import { sounds } from '../services/sound';

const ShareModal = lazy(() =>
  import('./ShareModal').then((m) => ({ default: m.ShareModal }))
);

const PAGE_SIZE = 50;

interface ChatRoomViewProps {
  room: Room;
  participant: Participant;
  onLeaveRoom: () => void;
  onRoomExpired: () => void;
  onRoomRemoved?: () => void;
  onRoomDeleted?: () => void;
}

interface RoomTimerProps {
  expiresAt: string;
  createdAt: string;
  onExpire: () => void;
  variant: 'badge' | 'bar';
}

// Isolated countdown timer so the 1s tick never re-renders MessageList or MessageInput
const RoomTimer: React.FC<RoomTimerProps> = React.memo(({ expiresAt, createdAt, onExpire, variant }) => {
  const hasExpiredRef = useRef(false);

  const totalDurationMs = useMemo(() => {
    if (expiresAt && createdAt) {
      const diff = new Date(expiresAt).getTime() - new Date(createdAt).getTime();
      if (diff > 0) return diff;
    }
    return 60 * 60 * 1000;
  }, [expiresAt, createdAt]);

  const compute = useCallback(() => {
    const remaining = new Date(expiresAt).getTime() - Date.now();
    return {
      ...formatTimeRemaining(remaining),
      pct: Math.min(100, Math.max(0, (Math.max(0, remaining) / totalDurationMs) * 100)),
    };
  }, [expiresAt, totalDurationMs]);

  const [state, setState] = useState(compute);

  useEffect(() => {
    hasExpiredRef.current = false;
    const tick = () => {
      const next = compute();
      setState(next);
      if (next.isExpired && !hasExpiredRef.current) {
        hasExpiredRef.current = true;
        onExpire();
      }
    };
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [compute, onExpire]);

  if (variant === 'bar') {
    return (
      <div className="w-full bg-outline-variant/30 h-[2px] overflow-hidden">
        <div
          className={`h-full transition-all duration-1000 ${
            state.isUrgent ? 'bg-rose-500' : 'bg-primary'
          }`}
          style={{ width: `${state.pct}%` }}
        />
      </div>
    );
  }

  return (
    <div
      title="Time until messages and room are deleted"
      className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-full text-xs font-semibold transition-colors ${
        state.isUrgent
          ? 'bg-rose-50 text-rose-600 dark:bg-rose-950/40 dark:text-rose-400 border border-rose-300 dark:border-rose-800 animate-pulse'
          : 'bg-surface-container text-on-surface-variant'
      }`}
    >
      <span className="material-symbols-outlined text-[16px]">timer</span>
      <span className="font-mono">{state.formatted}</span>
    </div>
  );
});

function mergeSortedMessages(existing: Message[], incoming: Message[]): Message[] {
  const byId = new Map<string, Message>();
  const clientToId = new Map<string, string>();
  for (const m of existing) {
    byId.set(m.id, m);
    if (m.client_id) clientToId.set(m.client_id, m.id);
  }

  let changed = false;
  for (const m of incoming) {
    const existingTempId = m.client_id ? clientToId.get(m.client_id) : undefined;
    if (existingTempId && existingTempId !== m.id) {
      const prev = byId.get(existingTempId);
      byId.delete(existingTempId);
      byId.set(m.id, {
        ...m,
        status: prev?.status === 'delivered' ? 'delivered' : m.status || 'sent',
      });
      clientToId.set(m.client_id!, m.id);
      changed = true;
      continue;
    }

    const prev = byId.get(m.id);
    if (!prev) {
      byId.set(m.id, m);
      if (m.client_id) clientToId.set(m.client_id, m.id);
      changed = true;
    } else if (
      m.edited_at !== prev.edited_at ||
      m.deleted_at !== prev.deleted_at ||
      m.content !== prev.content ||
      JSON.stringify(m.reactions) !== JSON.stringify(prev.reactions) ||
      (m.status === 'delivered' && prev.status !== 'delivered')
    ) {
      byId.set(m.id, {
        ...prev,
        ...m,
        status: prev.status === 'delivered' ? 'delivered' : m.status || prev.status,
      });
      changed = true;
    }
  }

  if (!changed) return existing;
  return Array.from(byId.values()).sort(
    (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)
  );
}

export const ChatRoomView: React.FC<ChatRoomViewProps> = ({
  room,
  participant,
  onLeaveRoom,
  onRoomExpired,
  onRoomRemoved,
  onRoomDeleted,
}) => {
  const [messages, setMessages] = useState<Message[]>([]);
  const [participants, setParticipants] = useState<{ id: string; nickname: string; online?: boolean }[]>([]);
  const [ownerId, setOwnerId] = useState<string | undefined>(room.owner_id);
  const [isLocked, setIsLocked] = useState<boolean>(Boolean(room.is_locked));
  const [typingUsers, setTypingUsers] = useState<TypingUser[]>([]);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('connected');
  const [reconnectNonce, setReconnectNonce] = useState(0);
  const [isLoadingHistory, setIsLoadingHistory] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [isExpired, setIsExpired] = useState(() => Date.parse(room.expires_at) <= Date.now());

  const [showShareModal, setShowShareModal] = useState(false);
  const [showPurgeModal, setShowPurgeModal] = useState(false);
  const [showPresencePopover, setShowPresencePopover] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [editingMessage, setEditingMessage] = useState<Message | null>(null);
  const [revealedViewOnce, setRevealedViewOnce] = useState<Record<string, string>>({});
  const [fileTransfers, setFileTransfers] = useState<FileTransferItem[]>([]);
  const [snackbarMessage, setSnackbarMessage] = useState<string | null>(null);
  const hasExpiredRef = useRef(false);
  const p2pRef = useRef<P2PFileTransferManager | null>(null);
  const participantsRef = useRef(participants);
  useEffect(() => {
    participantsRef.current = participants;
  }, [participants]);

  useEffect(() => {
    const manager = new P2PFileTransferManager(
      (targetId, payload) => {
        ChatService.sendSignal(room, participant, targetId, payload);
      },
      (items) => setFileTransfers(items)
    );
    p2pRef.current = manager;
    return () => {
      manager.destroy();
      p2pRef.current = null;
    };
  }, [room, participant]);

  const showToast = useCallback((msg: string) => {
    setSnackbarMessage(msg);
    setTimeout(() => {
      setSnackbarMessage((prev) => (prev === msg ? null : prev));
    }, 2600);
  }, []);

  const triggerExpired = useCallback(() => {
    if (hasExpiredRef.current) return;
    hasExpiredRef.current = true;
    setIsExpired(true);
    onRoomExpired();
  }, [onRoomExpired]);

  const hasExpiringMessages = messages.some((m) => !m.deleted_at && Boolean(m.expires_at));
  useEffect(() => {
    if (!hasExpiringMessages) return;
    const interval = setInterval(() => {
      const now = Date.now();
      setMessages((prev) => {
        let changed = false;
        const next = prev.map((m) => {
          if (!m.deleted_at && m.expires_at && Date.parse(m.expires_at) <= now) {
            changed = true;
            return { ...m, content: '', deleted_at: new Date(now).toISOString(), reactions: undefined };
          }
          return m;
        });
        return changed ? next : prev;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [hasExpiringMessages]);

  const hasTypingUsers = typingUsers.length > 0;
  useEffect(() => {
    if (!hasTypingUsers) return;
    const interval = setInterval(() => {
      const now = Date.now();
      setTypingUsers((prev) => {
        const next = prev.filter((u) => now - u.lastTypingAt < 2500);
        return next.length === prev.length ? prev : next;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [hasTypingUsers]);

  const loadHistory = useCallback(async () => {
    setIsLoadingHistory(true);
    setHistoryError(null);
    try {
      const history = await ChatService.getMessages(room.id, participant.session_token, undefined, {
        limit: PAGE_SIZE,
      });
      setHasMoreHistory(history.length >= PAGE_SIZE);
      setMessages((prev) => mergeSortedMessages(prev, history));
    } catch (err: any) {
      setHistoryError(err?.message || 'Failed to load messages.');
    } finally {
      setIsLoadingHistory(false);
    }
  }, [room.id, participant.session_token]);

  const handleLoadMore = useCallback(async () => {
    const oldestReal = messages.find((m) => !m.is_system && !m.id.startsWith('temp-'));
    if (!oldestReal || isLoadingMore) return;
    setIsLoadingMore(true);
    try {
      const older = await ChatService.getMessages(room.id, participant.session_token, undefined, {
        limit: PAGE_SIZE,
        before: oldestReal.created_at,
      });
      setHasMoreHistory(older.length >= PAGE_SIZE);
      if (older.length > 0) {
        setMessages((prev) => mergeSortedMessages(prev, older));
      }
    } catch {
      showToast('Failed to load earlier messages');
    } finally {
      setIsLoadingMore(false);
    }
  }, [messages, isLoadingMore, room.id, participant.session_token, showToast]);

  // Initial message history & real-time subscription
  useEffect(() => {
    let active = true;
    hasExpiredRef.current = false;

    ChatService.getMessages(room.id, participant.session_token, undefined, { limit: PAGE_SIZE })
      .then((history) => {
        if (!active) return;
        setHistoryError(null);
        setHasMoreHistory(history.length >= PAGE_SIZE);
        setMessages((prev) => mergeSortedMessages(prev, history));
      })
      .catch((err: any) => {
        if (!active) return;
        setHistoryError(err?.message || 'Failed to load messages.');
      })
      .finally(() => {
        if (!active) return;
        setIsLoadingHistory(false);
      });

    const unsubscribe = ChatService.subscribeToRoom(room, participant, {
      onMessage: (newMsg) => {
        setMessages((prev) => mergeSortedMessages(prev, [newMsg]));
        if (newMsg.participant_id !== participant.id) {
          sounds.playReceived();
        }
      },
      onMessageDelivered: (messageId) => {
        setMessages((prev) => {
          let changed = false;
          const next = prev.map((m) => {
            if (m.id === messageId && m.status !== 'delivered') {
              changed = true;
              return { ...m, status: 'delivered' as const };
            }
            return m;
          });
          return changed ? next : prev;
        });
      },
      onMessageUpdated: (updated) => {
        setMessages((prev) => mergeSortedMessages(prev, [updated]));
      },
      onMessageDeleted: (messageId, deletedAt) => {
        setRevealedViewOnce((prev) => {
          if (!(messageId in prev)) return prev;
          const next = { ...prev };
          delete next[messageId];
          return next;
        });
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? { ...m, content: '', deleted_at: deletedAt, reactions: undefined }
              : m
          )
        );
      },
      onMessageViewed: (messageId, viewedAt) => {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? { ...m, content: '', viewed_at: viewedAt, deleted_at: viewedAt, reactions: undefined }
              : m
          )
        );
      },
      onParticipantsUpdate: (updatedParticipants) => {
        setParticipants(updatedParticipants);
      },
      onSystemEvent: (text) => {
        const sysMsg: Message = {
          id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          room_id: room.id,
          participant_id: '',
          nickname: 'System',
          content: text,
          created_at: new Date().toISOString(),
          is_system: true,
        };
        setMessages((prev) => [...prev, sysMsg]);
        sounds.playJoin();
      },
      onTyping: (typers) => {
        setTypingUsers(typers);
      },
      onOwnerChanged: (nextOwnerId) => {
        setOwnerId(nextOwnerId);
      },
      onRoomSettings: (settings) => {
        setIsLocked(settings.is_locked);
      },
      onRemoved: () => {
        if (onRoomRemoved) onRoomRemoved();
        else onRoomExpired();
      },
      onRoomExpired: triggerExpired,
      onConnectionStatus: (status) => {
        setConnectionStatus(status);
      },
      onSignal: (fromId, fromNick, payload) => {
        void p2pRef.current?.handleSignal(fromId, fromNick, payload);
      },
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [room, participant, triggerExpired, onRoomExpired, onRoomRemoved, reconnectNonce]);

  const sendWithOptimistic = useCallback(
    async (
      content: string,
      existingClientId?: string,
      replyToId?: string,
      sendOpts?: { ttlSeconds?: number; viewOnce?: boolean }
    ) => {
      const clientId = existingClientId || generateUuid();
      const tempId = `temp-${clientId}`;
      const replyTarget = replyToId ? messages.find((m) => m.id === replyToId) : undefined;
      const optimistic: Message = {
        id: tempId,
        client_id: clientId,
        room_id: room.id,
        participant_id: participant.id,
        nickname: participant.nickname,
        content: sendOpts?.viewOnce ? '' : content,
        created_at: new Date().toISOString(),
        status: 'sending',
        ...(sendOpts?.viewOnce ? { view_once: true } : {}),
        ...(replyTarget
          ? {
              reply_to_id: replyTarget.id,
              reply_to_preview: {
                id: replyTarget.id,
                nickname: replyTarget.nickname,
                content: replyTarget.view_once ? 'One-time message' : replyTarget.content.slice(0, 60),
              },
            }
          : {}),
      };

      setMessages((prev) => {
        const exists = prev.some((m) => m.client_id === clientId);
        if (exists) {
          return prev.map((m) =>
            m.client_id === clientId ? { ...m, status: 'sending' } : m
          );
        }
        return [...prev, optimistic];
      });

      try {
        const msg = await ChatService.sendMessage(room, participant, content, clientId, replyToId, sendOpts);
        sounds.playSent();
        setMessages((prev) =>
          mergeSortedMessages(prev, [{ ...msg, client_id: clientId, status: msg.status || 'sent' }])
        );
      } catch (err) {
        setMessages((prev) =>
          prev.map((m) =>
            m.client_id === clientId || m.id === tempId ? { ...m, status: 'failed' } : m
          )
        );
        throw err;
      }
    },
    [room, participant, messages]
  );

  const handleSendMessage = useCallback(
    async (content: string, options?: { ttlSeconds?: number; viewOnce?: boolean }) => {
      const replyId = replyingTo?.id;
      setReplyingTo(null);
      await sendWithOptimistic(content, undefined, replyId, options);
    },
    [sendWithOptimistic, replyingTo]
  );

  const handleRevealViewOnce = useCallback(
    async (msg: Message) => {
      try {
        const res = await ChatService.revealViewOnceMessage(room, participant, msg.id);
        setRevealedViewOnce((prev) => ({ ...prev, [msg.id]: res.content }));
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msg.id
              ? { ...m, content: '', viewed_at: res.viewed_at, deleted_at: res.viewed_at, reactions: undefined }
              : m
          )
        );
      } catch (err: any) {
        showToast(err?.message || 'This one-time message is no longer available');
      }
    },
    [room, participant, showToast]
  );

  const handleHideViewOnce = useCallback((messageId: string) => {
    setRevealedViewOnce((prev) => {
      if (!(messageId in prev)) return prev;
      const next = { ...prev };
      delete next[messageId];
      return next;
    });
  }, []);

  const handleSaveEdit = useCallback(
    async (messageId: string, content: string) => {
      const updated = await ChatService.editMessage(room, participant, messageId, content);
      setMessages((prev) => mergeSortedMessages(prev, [updated]));
      showToast('Message edited');
    },
    [room, participant, showToast]
  );

  const handleDeleteMessage = useCallback(
    async (msg: Message) => {
      try {
        const { messageId, deleted_at } = await ChatService.deleteMessage(room, participant, msg.id);
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? { ...m, content: '', deleted_at, reactions: undefined }
              : m
          )
        );
        if (editingMessage?.id === messageId) setEditingMessage(null);
        showToast('Message deleted');
      } catch (err: any) {
        showToast(err?.message || 'Failed to delete message');
      }
    },
    [room, participant, editingMessage, showToast]
  );

  const handleToggleReaction = useCallback(
    async (msg: Message, emoji: string) => {
      try {
        const updated = await ChatService.toggleReaction(room, participant, msg.id, emoji);
        setMessages((prev) => mergeSortedMessages(prev, [updated]));
      } catch (err: any) {
        showToast(err?.message || 'Failed to react');
      }
    },
    [room, participant, showToast]
  );

  const handleCopyMessage = useCallback(
    async (content: string) => {
      try {
        await navigator.clipboard.writeText(content);
        showToast('Copied to clipboard');
      } catch {
        showToast('Unable to copy');
      }
    },
    [showToast]
  );

  const handleReplyMessage = useCallback((msg: Message) => {
    setEditingMessage(null);
    setReplyingTo(msg);
  }, []);

  const handleEditMessage = useCallback((msg: Message) => {
    setReplyingTo(null);
    setEditingMessage(msg);
  }, []);

  const handleRetryMessage = useCallback(
    (msg: Message) => {
      void sendWithOptimistic(msg.content, msg.client_id, msg.reply_to_id).catch(() => {
        showToast('Still unable to send. Please check your connection.');
      });
    },
    [sendWithOptimistic, showToast]
  );

  const handleDismissMessage = useCallback((msg: Message) => {
    setMessages((prev) => prev.filter((m) => m.id !== msg.id));
  }, []);

  const handleManualReconnect = useCallback(() => {
    setConnectionStatus('reconnecting');
    setReconnectNonce((n) => n + 1);
  }, []);

  const handleTypingChange = useCallback(
    (isTyping: boolean) => {
      if (room.typing_enabled === false) return;
      ChatService.sendTyping(room, participant, isTyping);
    },
    [room, participant]
  );

  const handleRemoveParticipant = useCallback(
    async (targetId: string, targetNick: string) => {
      try {
        await ChatService.removeParticipant(room, participant, targetId);
        showToast(`${targetNick} was removed.`);
      } catch (err: any) {
        showToast(err?.message || 'Failed to remove participant');
      }
    },
    [room, participant, showToast]
  );

  const handleToggleLock = useCallback(async () => {
    try {
      const updated = await ChatService.updateRoomSettings(room, participant, { isLocked: !isLocked });
      setIsLocked(Boolean(updated.is_locked));
      showToast(updated.is_locked ? 'Room locked (invite-only)' : 'Room unlocked');
    } catch (err: any) {
      showToast(err?.message || 'Failed to update room settings');
    }
  }, [room, participant, isLocked, showToast]);

  const isOwner = !ownerId || ownerId === participant.id;

  const handleOpenShareModal = useCallback(() => {
    setShowShareModal(true);
  }, []);

  const handleSendFile = useCallback(
    (file: File) => {
      const peers = participantsRef.current.filter((p) => p.id !== participant.id && p.online !== false);
      if (peers.length === 0) {
        showToast('No online peer in the room to receive the file.');
        return;
      }
      const manager = p2pRef.current;
      if (!manager) return;
      for (const peer of peers) {
        void manager.sendFileToPeer(file, peer.id, peer.nickname).catch((err: Error) => {
          showToast(err?.message || 'Failed to start file transfer');
        });
      }
      showToast(`Sending "${file.name}" (${formatFileSize(file.size)}) via P2P…`);
    },
    [participant.id, showToast]
  );

  const handleConfirmPurge = async () => {
    setShowPurgeModal(false);
    try {
      await ChatService.destroyRoom(room, participant.session_token);
      showToast('Room deleted and all messages wiped.');
      setTimeout(() => {
        if (onRoomDeleted) onRoomDeleted();
        else onLeaveRoom();
      }, 300);
    } catch (err: any) {
      showToast(err?.message || 'Failed to delete room');
    }
  };

  const activeCount = participants.length > 0 ? participants.length : 1;

  return (
    <div className="flex-1 flex flex-col w-full bg-[#f4f7fb] dark:bg-[#030712] min-h-[calc(100dvh-4rem)] pt-16 overflow-x-hidden transition-colors">
      {/* Main Chat Workspace Viewport — Instagram DM style full-bleed gradient */}
      <div className="max-w-4xl w-full mx-auto flex flex-col h-[calc(100dvh-4rem)] chat-gradient-bg shadow-xl sm:border-x border-black/5 dark:border-white/10 relative overflow-hidden">
        {/* Top Translucent Header Bar */}
        <div className="h-16 px-3 sm:px-5 bg-white/75 dark:bg-black/25 backdrop-blur-xl flex items-center justify-between border-b border-black/10 dark:border-white/10 flex-shrink-0 z-20 relative transition-colors">
          {/* Left: Back Arrow + Gradient Ring Avatar + Room Title + Status */}
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={onLeaveRoom}
              title="Leave Chat"
              className="w-9 h-9 -ml-1 sm:-ml-2 rounded-full flex items-center justify-center text-slate-700 hover:bg-black/5 hover:text-slate-900 dark:text-white/85 dark:hover:bg-white/10 dark:hover:text-white transition-colors"
            >
              <span className="material-symbols-outlined text-[22px]">arrow_back</span>
            </button>

            <div className="relative flex-shrink-0">
              <div className="w-10 h-10 rounded-full p-[2px] bg-gradient-to-tr from-[#0095f6] via-[#4f46e5] to-[#a855f7]">
                <div className="w-full h-full rounded-full bg-white dark:bg-[#091224] text-slate-900 dark:text-white font-bold text-xs flex items-center justify-center">
                  TC
                </div>
              </div>
              <span
                className={`absolute bottom-0 right-0 w-3 h-3 rounded-full border-2 border-white dark:border-[#091224] ${
                  connectionStatus === 'connected'
                    ? 'bg-emerald-500 dark:bg-emerald-400'
                    : connectionStatus === 'reconnecting'
                    ? 'bg-amber-500 dark:bg-amber-400 animate-pulse'
                    : 'bg-rose-500 dark:bg-rose-400'
                }`}
              />
            </div>

            <div className="flex flex-col min-w-0">
              <span className="text-sm sm:text-[15px] font-bold text-slate-900 dark:text-white truncate flex items-center gap-1.5">
                <span className="truncate">{room.room_token}</span>
                {isLocked && (
                  <span
                    className="material-symbols-outlined text-[15px] text-amber-500 dark:text-amber-400 flex-shrink-0"
                    title="Room locked (invite-only)"
                  >
                    lock
                  </span>
                )}
              </span>
              <span
                className={`text-xs font-medium flex items-center gap-1.5 ${
                  connectionStatus === 'connected'
                    ? 'text-slate-600 dark:text-white/70'
                    : connectionStatus === 'reconnecting'
                    ? 'text-amber-600 dark:text-amber-300'
                    : 'text-rose-600 dark:text-rose-300'
                }`}
              >
                {connectionStatus === 'connected' ? (
                  typingUsers.some((u) => u.participantId !== participant.id) ? (
                    <span className="text-emerald-600 dark:text-emerald-400 font-semibold truncate">
                      {(() => {
                        const others = typingUsers.filter((u) => u.participantId !== participant.id);
                        return others.length === 1
                          ? `${others[0].nickname} is typing…`
                          : `${others.length} people typing…`;
                      })()}
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setShowPresencePopover((p) => !p)}
                      className="hover:underline text-left"
                    >
                      {activeCount} active now
                    </button>
                  )
                ) : connectionStatus === 'reconnecting' ? (
                  'Reconnecting…'
                ) : (
                  <>
                    <span>Disconnected</span>
                    <button
                      type="button"
                      onClick={handleManualReconnect}
                      className="underline font-semibold hover:opacity-80"
                    >
                      Retry
                    </button>
                  </>
                )}
              </span>
            </div>
          </div>

          {/* Right: Countdown + Search + Share + Delete */}
          <div className="flex items-center gap-1 sm:gap-1.5">
            <RoomTimer
              expiresAt={room.expires_at}
              createdAt={room.created_at}
              onExpire={triggerExpired}
              variant="badge"
            />

            <button
              type="button"
              onClick={() => {
                setShowSearch((s) => {
                  if (s) setSearchQuery('');
                  return !s;
                });
              }}
              title="Search messages"
              aria-label="Search messages"
              className={`w-9 h-9 rounded-full flex items-center justify-center transition-colors ${
                showSearch
                  ? 'bg-black/10 text-slate-900 dark:bg-white/20 dark:text-white'
                  : 'text-slate-600 hover:bg-black/5 hover:text-slate-900 dark:text-white/80 dark:hover:bg-white/10 dark:hover:text-white'
              }`}
            >
              <span className="material-symbols-outlined text-[20px]">search</span>
            </button>

            <button
              type="button"
              onClick={handleOpenShareModal}
              title="Share Room Link"
              className="w-9 h-9 rounded-full flex items-center justify-center text-slate-600 hover:bg-black/5 hover:text-slate-900 dark:text-white/80 dark:hover:bg-white/10 dark:hover:text-white transition-colors"
            >
              <span className="material-symbols-outlined text-[20px]">share</span>
            </button>

            {isOwner ? (
              <button
                type="button"
                onClick={() => setShowPurgeModal(true)}
                title="Delete Room for Everyone"
                aria-label="Delete Room for Everyone"
                className="w-9 h-9 rounded-full flex items-center justify-center text-slate-600 hover:text-rose-600 hover:bg-rose-500/10 dark:text-white/80 dark:hover:text-rose-400 dark:hover:bg-rose-500/20 transition-colors"
              >
                <span className="material-symbols-outlined text-[20px]">delete</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={onLeaveRoom}
                title="Leave Room"
                aria-label="Leave Room"
                className="w-9 h-9 rounded-full flex items-center justify-center text-slate-600 hover:text-rose-600 hover:bg-rose-500/10 dark:text-white/80 dark:hover:text-rose-400 dark:hover:bg-rose-500/20 transition-colors"
              >
                <span className="material-symbols-outlined text-[20px]">logout</span>
              </button>
            )}
          </div>

          {/* Participants Presence Popover */}
          {showPresencePopover && (
            <div className="absolute top-16 left-4 sm:left-16 mt-1 w-64 bg-surface border border-outline-variant/70 rounded-2xl shadow-xl p-3 z-30 animate-pop-in">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-bold text-on-surface">
                  Participants ({activeCount})
                </span>
                <button
                  type="button"
                  onClick={() => setShowPresencePopover(false)}
                  aria-label="Close participants list"
                  className="text-on-surface-variant hover:text-on-surface text-xs"
                >
                  ×
                </button>
              </div>
              <ul className="space-y-1.5 max-h-48 overflow-y-auto">
                {(participants.length > 0 ? participants : [{ id: participant.id, nickname: participant.nickname, online: true }]).map((p) => {
                  const pIsOwner = ownerId ? p.id === ownerId : p.id === participant.id;
                  return (
                    <li key={p.id} className="flex items-center justify-between gap-2 text-xs py-1 px-1.5 rounded-lg hover:bg-surface-container">
                      <span className="truncate font-medium text-on-surface flex items-center gap-1 min-w-0">
                        <span className="truncate">{p.nickname}</span>
                        {p.id === participant.id && <span className="text-on-surface-variant">(you)</span>}
                        {pIsOwner && (
                          <span className="px-1.5 py-0.2 rounded-full bg-primary/15 text-primary text-[9px] font-semibold uppercase flex-shrink-0">
                            Owner
                          </span>
                        )}
                      </span>
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        <span
                          className={`inline-flex items-center gap-1 text-[10px] font-medium ${
                            p.online === false ? 'text-amber-500' : 'text-emerald-500'
                          }`}
                        >
                          <span
                            className={`w-1.5 h-1.5 rounded-full ${
                              p.online === false ? 'bg-amber-500' : 'bg-emerald-500'
                            }`}
                          />
                          {p.online === false ? 'away' : 'online'}
                        </span>
                        {isOwner && p.id !== participant.id && (
                          <button
                            type="button"
                            onClick={() => void handleRemoveParticipant(p.id, p.nickname)}
                            title={`Remove ${p.nickname}`}
                            aria-label={`Remove ${p.nickname}`}
                            className="text-[10px] text-rose-500 hover:underline font-semibold"
                          >
                            Remove
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
              {isOwner && (
                <button
                  type="button"
                  onClick={() => void handleToggleLock()}
                  className="mt-2 pt-2 border-t border-outline-variant/40 w-full flex items-center justify-between text-xs font-medium text-on-surface hover:text-primary transition-colors px-1"
                >
                  <span className="flex items-center gap-1.5">
                    <span className="material-symbols-outlined text-[16px]">
                      {isLocked ? 'lock_open' : 'lock'}
                    </span>
                    <span>{isLocked ? 'Unlock room' : 'Lock room (invite-only)'}</span>
                  </span>
                </button>
              )}
            </div>
          )}
        </div>

        {/* Lifespan Progress Line */}
        <RoomTimer
          expiresAt={room.expires_at}
          createdAt={room.created_at}
          onExpire={triggerExpired}
          variant="bar"
        />

        {/* In-Room Search Bar */}
        {showSearch && (
          <div className="px-4 py-2 bg-surface-container-low border-b border-outline-variant/40 flex items-center gap-2 animate-fade-in">
            <span className="material-symbols-outlined text-[18px] text-on-surface-variant">search</span>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search loaded messages…"
              autoFocus
              className="flex-1 bg-transparent text-xs text-on-surface placeholder:text-on-surface-variant/60 outline-none"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="text-xs text-on-surface-variant hover:text-on-surface"
              >
                Clear
              </button>
            )}
          </div>
        )}

        {/* Messages List Feed */}
        <MessageList
          messages={messages}
          currentParticipant={participant}
          typingUsers={typingUsers}
          isLoadingHistory={isLoadingHistory}
          historyError={historyError}
          hasMoreHistory={hasMoreHistory}
          isLoadingMore={isLoadingMore}
          searchQuery={searchQuery}
          revealedViewOnce={revealedViewOnce}
          onRevealViewOnce={handleRevealViewOnce}
          onHideViewOnce={handleHideViewOnce}
          onLoadMore={handleLoadMore}
          onRetryLoadHistory={loadHistory}
          onRetryMessage={handleRetryMessage}
          onDismissMessage={handleDismissMessage}
          onReplyMessage={handleReplyMessage}
          onEditMessage={handleEditMessage}
          onDeleteMessage={handleDeleteMessage}
          onToggleReaction={handleToggleReaction}
          onCopyMessage={handleCopyMessage}
          onOpenShareModal={handleOpenShareModal}
        />

        {/* P2P File Transfers Progress Strip */}
        {fileTransfers.length > 0 && (
          <div className="px-3 sm:px-5 pt-2 flex flex-col gap-1.5 flex-shrink-0 z-10">
            {fileTransfers.map((ft) => (
              <div
                key={ft.id}
                className="flex items-center gap-2.5 px-3 py-1.5 rounded-2xl bg-black/45 backdrop-blur-xl border border-white/15 text-xs text-white"
              >
                <span className="material-symbols-outlined text-[18px] text-sky-400 flex-shrink-0">
                  {ft.direction === 'send' ? 'upload_file' : 'download'}
                </span>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-white truncate">
                      {ft.fileName} ({formatFileSize(ft.fileSize)})
                    </span>
                    <span className="text-[10px] text-white/75 flex-shrink-0">
                      {ft.status === 'failed'
                        ? ft.error || 'Failed'
                        : ft.status === 'completed'
                        ? ft.direction === 'send'
                          ? `Sent to ${ft.peerNickname}`
                          : `From ${ft.peerNickname}`
                        : `${ft.progress}%`}
                    </span>
                  </div>
                  {ft.status !== 'completed' && ft.status !== 'failed' && (
                    <div className="w-full h-1 bg-white/15 rounded-full overflow-hidden mt-1">
                      <div
                        className="h-full bg-gradient-to-r from-[#0095f6] to-[#6366f1] transition-all duration-150"
                        style={{ width: `${ft.progress}%` }}
                      />
                    </div>
                  )}
                </div>
                {ft.status === 'completed' && ft.downloadUrl && (
                  <a
                    href={ft.downloadUrl}
                    download={ft.fileName}
                    className="px-2.5 py-1 rounded-full bg-[#0095f6] text-white text-[11px] font-semibold hover:bg-[#1aa3ff] flex-shrink-0"
                  >
                    Save
                  </a>
                )}
                <button
                  type="button"
                  onClick={() => p2pRef.current?.dismiss(ft.id)}
                  aria-label="Dismiss transfer"
                  className="text-white/70 hover:text-white px-1 flex-shrink-0"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        )}

        {/* Message Input Composer */}
        <MessageInput
          key={editingMessage?.id ?? 'composer'}
          onSendMessage={handleSendMessage}
          onSendFile={handleSendFile}
          onSaveEdit={handleSaveEdit}
          onTypingChange={handleTypingChange}
          replyingTo={replyingTo}
          onCancelReply={() => setReplyingTo(null)}
          editingMessage={editingMessage}
          onCancelEdit={() => setEditingMessage(null)}
          disabled={isExpired}
        />
      </div>

      {/* Delete / Purge Confirmation Modal */}
      {showPurgeModal && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-xs z-50 flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-surface rounded-3xl max-w-sm w-full p-6 shadow-2xl flex flex-col gap-4 border border-outline-variant/50 animate-pop-in">
            <div className="w-12 h-12 rounded-full bg-rose-50 dark:bg-rose-950/50 text-rose-600 dark:text-rose-400 flex items-center justify-center mx-auto">
              <span className="material-symbols-outlined text-[26px]">delete_forever</span>
            </div>

            <div className="text-center space-y-1.5">
              <h3 className="text-base font-bold text-on-surface">
                Delete this chat room?
              </h3>
              <p className="text-xs text-on-surface-variant leading-relaxed">
                This will immediately close the room and delete all messages for everyone. This cannot be undone.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowPurgeModal(false)}
                className="flex-1 py-2.5 px-4 rounded-full text-xs font-semibold text-on-surface-variant hover:bg-surface-container transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmPurge}
                className="flex-1 py-2.5 px-4 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold shadow-sm transition-all"
              >
                Delete for Everyone
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Snackbar Toast */}
      {snackbarMessage && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-50 flex items-center gap-2 bg-on-surface text-surface px-4 py-2.5 rounded-full shadow-lg animate-fade-in text-xs font-medium">
          <span className="material-symbols-outlined text-[18px]">check_circle</span>
          <span>{snackbarMessage}</span>
        </div>
      )}

      {/* Lazy-loaded Share Modal */}
      {showShareModal && (
        <Suspense fallback={null}>
          <ShareModal
            roomToken={room.room_token}
            onClose={() => setShowShareModal(false)}
          />
        </Suspense>
      )}
    </div>
  );
};
