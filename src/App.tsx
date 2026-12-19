import { useState, useEffect, useCallback, useRef, lazy, Suspense } from 'react';
import { Navbar } from './components/Navbar';
import { HomeView } from './components/HomeView';
import { ChatService } from './services/chatService';
import type { Room, Participant, RoomOptions } from './types';

const ChatRoomView = lazy(() =>
  import('./components/ChatRoomView').then((m) => ({ default: m.ChatRoomView }))
);
const RoomExpiredView = lazy(() =>
  import('./components/RoomExpiredView').then((m) => ({ default: m.RoomExpiredView }))
);
const JoinPromptModal = lazy(() =>
  import('./components/JoinPromptModal').then((m) => ({ default: m.JoinPromptModal }))
);
const SupabaseConfigModal = lazy(() =>
  import('./components/SupabaseConfigModal').then((m) => ({ default: m.SupabaseConfigModal }))
);

type AppState = 'home' | 'chat' | 'expired';

export default function App() {
  const [appState, setAppState] = useState<AppState>('home');
  const [currentRoom, setCurrentRoom] = useState<Room | null>(null);
  const [currentParticipant, setCurrentParticipant] = useState<Participant | null>(null);
  const [expiredReason, setExpiredReason] = useState<string | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [promptToken, setPromptToken] = useState<string | null>(null);
  const [promptRequiresPassword, setPromptRequiresPassword] = useState(false);
  const [promptIsLocked, setPromptIsLocked] = useState(false);
  const [showSupabaseModal, setShowSupabaseModal] = useState(false);
  const [, setConfigVersion] = useState(0);

  const appStateRef = useRef<AppState>(appState);
  useEffect(() => {
    appStateRef.current = appState;
  }, [appState]);

  // Extract room token from URL (?room=tc-xxxx-xxxx, /room/tc-xxxx-xxxx, or #tc-xxxx-xxxx)
  const getUrlRoomToken = (): string | null => {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const queryRoom = urlParams.get('room');
      if (queryRoom) return ChatService.normalizeToken(queryRoom);

      if (window.location.pathname.includes('/room/')) {
        return ChatService.normalizeToken(window.location.pathname);
      }

      const hash = window.location.hash.trim();
      if (hash) {
        return ChatService.normalizeToken(hash);
      }
    } catch {
      // Fallback
    }
    return null;
  };

  // Inspect URL on initial load and on popstate (browser back/forward)
  const handleUrlRoute = useCallback(async () => {
    const token = getUrlRoomToken();
    if (!token) {
      if (appStateRef.current !== 'home') {
        setAppState('home');
        setCurrentRoom(null);
        setCurrentParticipant(null);
      }
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const room = await ChatService.getRoomByToken(token);
      if (!room) {
        setAppState('expired');
        setIsLoading(false);
        return;
      }

      let savedSession: string | null = null;
      try {
        savedSession = sessionStorage.getItem(`tempchat_session_${room.id}`);
      } catch {
        savedSession = null;
      }

      if (savedSession) {
        try {
          const participant = JSON.parse(savedSession) as Participant;
          if (participant && participant.room_id === room.id && participant.session_token) {
            setCurrentRoom(room);
            setCurrentParticipant(participant);
            setAppState('chat');
            setIsLoading(false);
            return;
          }
        } catch {
          // Session parse error, proceed to join prompt
        }
      }

      setPromptToken(token);
      setPromptRequiresPassword(Boolean(room.requires_password));
      setPromptIsLocked(Boolean(room.is_locked));
      setIsLoading(false);
    } catch {
      setAppState('expired');
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    void Promise.resolve().then(handleUrlRoute);

    const onPopState = () => {
      void Promise.resolve().then(handleUrlRoute);
    };

    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [handleUrlRoute]);

  const handleCreateRoom = async (nickname: string, durationMinutes: number, options?: RoomOptions) => {
    setIsLoading(true);
    setError(null);
    setExpiredReason(undefined);
    try {
      const { room, participant } = await ChatService.createRoom(nickname, durationMinutes, options);
      setCurrentRoom(room);
      setCurrentParticipant(participant);
      setAppState('chat');

      const newUrl = `/?room=${room.room_token}`;
      window.history.pushState(null, '', newUrl);
    } catch (err: any) {
      setError(err.message || 'Failed to create temporary room');
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const handleJoinRoom = async (token: string, nickname?: string, password?: string) => {
    if (!nickname) {
      setPromptToken(token);
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      const { room, participant } = await ChatService.joinRoom(token, nickname, password);
      setCurrentRoom(room);
      setCurrentParticipant(participant);
      setPromptToken(null);
      setPromptRequiresPassword(false);
      setPromptIsLocked(false);
      setAppState('chat');

      const newUrl = `/?room=${room.room_token}`;
      window.history.pushState(null, '', newUrl);
    } catch (err: any) {
      setError(err.message || 'Room not found or expired');
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const handleLeaveRoom = useCallback(async () => {
    if (currentRoom && currentParticipant) {
      await ChatService.leaveRoom(currentRoom, currentParticipant);
    }
    setCurrentRoom(null);
    setCurrentParticipant(null);
    setAppState('home');
    window.history.pushState(null, '', '/');
  }, [currentRoom, currentParticipant]);

  const handleRoomDeleted = useCallback(() => {
    setCurrentRoom(null);
    setCurrentParticipant(null);
    setAppState('home');
    window.history.pushState(null, '', '/');
  }, []);

  const handleRoomExpired = useCallback(() => {
    setCurrentRoom(null);
    setCurrentParticipant(null);
    setExpiredReason(undefined);
    setAppState('expired');
  }, []);

  const handleRoomRemoved = useCallback(() => {
    setCurrentRoom(null);
    setCurrentParticipant(null);
    setExpiredReason('You were removed from this room by the room owner.');
    setAppState('expired');
  }, []);

  const handleBackHome = useCallback(async () => {
    if (currentRoom && currentParticipant) {
      await ChatService.leaveRoom(currentRoom, currentParticipant);
    }
    setAppState('home');
    setCurrentRoom(null);
    setCurrentParticipant(null);
    setPromptToken(null);
    setError(null);
    window.history.pushState(null, '', '/');
  }, [currentRoom, currentParticipant]);

  return (
    <div className="min-h-screen flex flex-col bg-m3-surface text-m3-on-surface transition-colors duration-200">
      <Navbar
        onOpenSupabaseModal={() => setShowSupabaseModal(true)}
        onHomeClick={handleBackHome}
      />

      <main className="flex-1 flex flex-col">
        {appState === 'home' && (
          <HomeView
            onCreateRoom={handleCreateRoom}
            onJoinRoom={handleJoinRoom}
            isLoading={isLoading}
            error={error}
          />
        )}

        <Suspense
          fallback={
            <div className="flex-1 flex items-center justify-center pt-16 text-xs text-on-surface-variant">
              Loading…
            </div>
          }
        >
          {appState === 'chat' && currentRoom && currentParticipant && (
            <ChatRoomView
              room={currentRoom}
              participant={currentParticipant}
              onLeaveRoom={handleLeaveRoom}
              onRoomExpired={handleRoomExpired}
              onRoomRemoved={handleRoomRemoved}
              onRoomDeleted={handleRoomDeleted}
            />
          )}

          {appState === 'expired' && (
            <RoomExpiredView onBackHome={handleBackHome} reason={expiredReason} />
          )}
        </Suspense>
      </main>

      {promptToken && (
        <Suspense fallback={null}>
          <JoinPromptModal
            roomToken={promptToken}
            requiresPassword={promptRequiresPassword}
            isLocked={promptIsLocked}
            isLoading={isLoading}
            error={error}
            onJoin={(nick, pw) => handleJoinRoom(promptToken, nick, pw)}
            onCancel={() => {
              setPromptToken(null);
              setPromptRequiresPassword(false);
              setPromptIsLocked(false);
              handleBackHome();
            }}
          />
        </Suspense>
      )}

      {showSupabaseModal && (
        <Suspense fallback={null}>
          <SupabaseConfigModal
            onClose={() => setShowSupabaseModal(false)}
            onConfigSaved={() => setConfigVersion((v) => v + 1)}
          />
        </Suspense>
      )}
    </div>
  );
}
