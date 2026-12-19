export interface Room {
  id: string;
  room_token: string;
  expires_at: string;
  last_activity_at: string;
  created_at: string;
  owner_id?: string;
  burn_on_exit?: boolean;
  typing_enabled?: boolean;
  requires_password?: boolean;
  is_locked?: boolean;
}

export interface RoomOptions {
  burnOnExit?: boolean;
  typingEnabled?: boolean;
  password?: string;
  isLocked?: boolean;
}

export interface Participant {
  id: string;
  room_id: string;
  nickname: string;
  session_token: string;
  joined_at: string;
  last_seen_at: string;
}

export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'failed';

export interface ReplyPreview {
  id: string;
  nickname: string;
  content: string;
  deleted?: boolean;
}

export interface Message {
  id: string;
  room_id: string;
  participant_id: string;
  nickname: string;
  content: string;
  created_at: string;
  is_system?: boolean;
  client_id?: string;
  status?: MessageStatus;
  edited_at?: string;
  deleted_at?: string;
  reply_to_id?: string;
  reply_to_preview?: ReplyPreview;
  reactions?: Record<string, string[]>;
  expires_at?: string;
  view_once?: boolean;
  viewed_at?: string;
}

export interface SendMessageOptions {
  clientId?: string;
  replyToId?: string;
  ttlSeconds?: number;
  viewOnce?: boolean;
}

export interface ExpirationOption {
  label: string;
  valueMinutes: number;
  description: string;
}

export const EXPIRATION_OPTIONS: ExpirationOption[] = [
  { label: '10 Minutes', valueMinutes: 10, description: 'Quick burst chat' },
  { label: '1 Hour', valueMinutes: 60, description: 'Standard private session' },
  { label: '6 Hours', valueMinutes: 360, description: 'Extended discussion' },
  { label: '24 Hours', valueMinutes: 1440, description: 'Full day collaboration' },
];

export interface TypingUser {
  participantId: string;
  nickname: string;
  lastTypingAt: number;
}
