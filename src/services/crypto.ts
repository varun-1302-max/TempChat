/**
 * Cryptographically secure utilities for TempChat
 */

// Generate an unpredictable, URL-safe room token: e.g. tc-a7f3-9d2e
export function generateRoomToken(): string {
  const chars = '23456789abcdefghjkmnpqrstuvwxyz'; // removed easily confused characters: 0, o, 1, l, i
  const limit = 256 - (256 % chars.length); // rejection sampling avoids modulo bias
  const picked: string[] = [];
  const buf = new Uint8Array(16);

  while (picked.length < 8) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && picked.length < 8; i++) {
      if (buf[i] < limit) {
        picked.push(chars[buf[i] % chars.length]);
      }
    }
  }

  return `tc-${picked.slice(0, 4).join('')}-${picked.slice(4, 8).join('')}`;
}

// Generate unpredictable session token for participant authorization
export function generateSessionToken(): string {
  const array = new Uint8Array(24);
  crypto.getRandomValues(array);
  return Array.from(array, byte => byte.toString(16).padStart(2, '0')).join('');
}

// Generate random ID for messages / participants in local mode
export function generateUuid(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // Fallback RFC4122 v4
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  buf[6] = (buf[6] & 0x0f) | 0x40;
  buf[8] = (buf[8] & 0x3f) | 0x80;
  const hex = Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Sanitize message text: trim and strip non-printable control characters
export function sanitizeMessage(raw: string): string {
  return Array.from(raw)
    .filter(ch => {
      const code = ch.charCodeAt(0);
      return (code >= 32 && code !== 127) || code === 9 || code === 10 || code === 13 || code > 159;
    })
    .join('')
    .trim();
}

// Format duration remaining
export function formatTimeRemaining(msRemaining: number): {
  formatted: string;
  isUrgent: boolean;
  isExpired: boolean;
} {
  if (msRemaining <= 0) {
    return { formatted: '00:00', isUrgent: true, isExpired: true };
  }

  const totalSeconds = Math.floor(msRemaining / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const pad = (n: number) => n.toString().padStart(2, '0');

  let formatted = '';
  if (hours > 0) {
    formatted = `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  } else {
    formatted = `${pad(minutes)}:${pad(seconds)}`;
  }

  // Urgent if less than 2 minutes remaining
  const isUrgent = totalSeconds < 120;

  return { formatted, isUrgent, isExpired: false };
}

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

const EMOJI_START_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u;

/**
 * Truncate text by Unicode grapheme cluster so compound emojis, flags, and skin tones never split.
 */
export function sliceGraphemes(text: string, maxGraphemes: number): string {
  if (!text) return '';
  if (!graphemeSegmenter) {
    return Array.from(text).slice(0, maxGraphemes).join('');
  }
  const segments = Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  if (segments.length <= maxGraphemes) return text;
  return segments.slice(0, maxGraphemes).join('') + '…';
}

/**
 * Validate that a reaction string is a single valid Unicode emoji grapheme.
 */
export function isValidEmojiReaction(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (/[<>a-zA-Z\s]/.test(trimmed)) return false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  if (!EMOJI_START_RE.test(trimmed)) return false;
  if (graphemeSegmenter) {
    const segs = Array.from(graphemeSegmenter.segment(trimmed));
    if (segs.length !== 1) return false;
  }
  return true;
}
