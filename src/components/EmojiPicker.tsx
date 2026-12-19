import React, { useEffect, useMemo, useRef, useState } from 'react';

interface CompactEmoji {
  group?: number;
  hexcode: string;
  label: string;
  tags?: string[];
  unicode: string;
  skins?: { unicode: string; label?: string }[];
}

interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
  onClose?: () => void;
  className?: string;
}

const RECENT_KEY = 'tempchat_recent_emojis';
const SKIN_TONE_KEY = 'tempchat_skin_tone';
const MAX_RECENT = 24;

const CATEGORIES = [
  { id: -1, icon: 'schedule', label: 'Recent' },
  { id: 0, icon: 'mood', label: 'Smileys' },
  { id: 1, icon: 'person', label: 'People' },
  { id: 3, icon: 'pets', label: 'Animals' },
  { id: 4, icon: 'restaurant', label: 'Food' },
  { id: 5, icon: 'flight', label: 'Travel' },
  { id: 6, icon: 'sports_soccer', label: 'Activities' },
  { id: 7, icon: 'lightbulb', label: 'Objects' },
  { id: 8, icon: 'favorite', label: 'Symbols' },
  { id: 9, icon: 'flag', label: 'Flags' },
] as const;

const SKIN_TONES = [
  { index: -1, swatch: '🟡', label: 'Default' },
  { index: 0, swatch: '🏻', label: 'Light' },
  { index: 1, swatch: '🏼', label: 'Medium-Light' },
  { index: 2, swatch: '🏽', label: 'Medium' },
  { index: 3, swatch: '🏾', label: 'Medium-Dark' },
  { index: 4, swatch: '🏿', label: 'Dark' },
] as const;

function readRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function saveRecent(emoji: string): string[] {
  const next = [emoji, ...readRecent().filter((e) => e !== emoji)].slice(0, MAX_RECENT);
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
  return next;
}

function readSkinTone(): number {
  try {
    const raw = Number(localStorage.getItem(SKIN_TONE_KEY));
    return Number.isInteger(raw) && raw >= -1 && raw <= 4 ? raw : -1;
  } catch {
    return -1;
  }
}

let cachedDataset: CompactEmoji[] | null = null;
let pendingDataset: Promise<CompactEmoji[]> | null = null;

function loadDataset(): Promise<CompactEmoji[]> {
  if (cachedDataset) return Promise.resolve(cachedDataset);
  if (pendingDataset) return pendingDataset;
  pendingDataset = import('emojibase-data/en/compact.json').then((mod) => {
    const list = (mod.default || mod) as CompactEmoji[];
    // Exclude group 2 (Component: bare modifiers)
    cachedDataset = list.filter((e) => typeof e.group === 'number' && e.group !== 2);
    return cachedDataset;
  });
  return pendingDataset;
}

function resolveEmoji(entry: CompactEmoji, skinTone: number): string {
  if (skinTone >= 0 && entry.skins && entry.skins[skinTone]) {
    return entry.skins[skinTone].unicode;
  }
  return entry.unicode;
}

export const EmojiPicker: React.FC<EmojiPickerProps> = ({ onSelect, onClose, className = '' }) => {
  const [dataset, setDataset] = useState<CompactEmoji[] | null>(cachedDataset);
  const [search, setSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState<number>(0);
  const [recent, setRecent] = useState<string[]>(readRecent);
  const [skinTone, setSkinTone] = useState<number>(readSkinTone);
  const rootRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    if (!cachedDataset) {
      void loadDataset().then((list) => {
        if (active) setDataset(list);
      });
    }
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose?.();
    };
    const handleClickOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onClose?.();
      }
    };
    document.addEventListener('keydown', handleKey);
    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('keydown', handleKey);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [onClose]);

  const handlePick = (emoji: string) => {
    setRecent(saveRecent(emoji));
    onSelect(emoji);
  };

  const handleSkinTone = (tone: number) => {
    setSkinTone(tone);
    try {
      localStorage.setItem(SKIN_TONE_KEY, String(tone));
    } catch {
      // ignore storage errors
    }
  };

  const visibleItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!dataset) return [];
    if (q) {
      const results: { unicode: string; label: string }[] = [];
      for (const e of dataset) {
        if (
          e.label.toLowerCase().includes(q) ||
          (e.tags && e.tags.some((t) => t.toLowerCase().includes(q)))
        ) {
          results.push({ unicode: resolveEmoji(e, skinTone), label: e.label });
          if (results.length >= 240) break;
        }
      }
      return results;
    }
    if (activeCategory === -1) {
      return recent.map((unicode) => ({ unicode, label: unicode }));
    }
    return dataset
      .filter((e) => e.group === activeCategory)
      .map((e) => ({ unicode: resolveEmoji(e, skinTone), label: e.label }));
  }, [dataset, search, activeCategory, recent, skinTone]);

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="Emoji picker"
      className={`w-[min(320px,calc(100vw-2rem))] bg-surface border border-outline-variant/70 rounded-2xl shadow-xl flex flex-col overflow-hidden z-40 animate-pop-in ${className}`}
    >
      {/* Search Bar */}
      <div className="p-2 border-b border-outline-variant/40 flex items-center gap-1.5">
        <div className="flex-1 flex items-center gap-1.5 bg-surface-container rounded-xl px-2.5 py-1.5">
          <span className="material-symbols-outlined text-[16px] text-on-surface-variant">search</span>
          <input
            ref={searchRef}
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search emojis…"
            aria-label="Search emojis"
            className="w-full bg-transparent text-xs text-on-surface placeholder:text-on-surface-variant/60 outline-none"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              aria-label="Clear emoji search"
              className="text-on-surface-variant hover:text-on-surface text-xs"
            >
              ×
            </button>
          )}
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close emoji picker"
            className="w-7 h-7 rounded-full flex items-center justify-center text-on-surface-variant hover:bg-surface-container"
          >
            <span className="material-symbols-outlined text-[16px]">close</span>
          </button>
        )}
      </div>

      {/* Category Tabs */}
      {!search.trim() && (
        <div className="flex items-center justify-between px-1 py-1 border-b border-outline-variant/40 overflow-x-auto">
          {CATEGORIES.map((cat) => (
            <button
              key={cat.id}
              type="button"
              onClick={() => setActiveCategory(cat.id)}
              title={cat.label}
              aria-label={cat.label}
              className={`w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 transition-colors ${
                activeCategory === cat.id
                  ? 'bg-primary/15 text-primary'
                  : 'text-on-surface-variant hover:bg-surface-container'
              }`}
            >
              <span className="material-symbols-outlined text-[17px]">{cat.icon}</span>
            </button>
          ))}
        </div>
      )}

      {/* Emoji Grid */}
      <div className="h-52 overflow-y-auto p-2">
        {!dataset ? (
          <div className="h-full flex items-center justify-center text-xs text-on-surface-variant">
            Loading emojis…
          </div>
        ) : visibleItems.length === 0 ? (
          <div className="h-full flex items-center justify-center text-xs text-on-surface-variant">
            {activeCategory === -1 && !search.trim() ? 'No recently used emojis yet' : 'No matching emojis'}
          </div>
        ) : (
          <div className="grid grid-cols-8 gap-0.5">
            {visibleItems.map((item, idx) => (
              <button
                key={`${item.unicode}-${idx}`}
                type="button"
                title={item.label}
                aria-label={item.label}
                onClick={() => handlePick(item.unicode)}
                className="font-emoji w-9 h-9 sm:w-8 sm:h-8 rounded-lg hover:bg-surface-container active:scale-95 flex items-center justify-center text-xl transition-transform"
              >
                {item.unicode}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Skin Tone Selector */}
      <div className="px-2.5 py-1.5 border-t border-outline-variant/40 flex items-center justify-between bg-surface-container-low">
        <span className="text-[10px] text-on-surface-variant font-medium">Skin tone</span>
        <div className="flex items-center gap-1">
          {SKIN_TONES.map((tone) => (
            <button
              key={tone.index}
              type="button"
              title={tone.label}
              aria-label={`Skin tone: ${tone.label}`}
              onClick={() => handleSkinTone(tone.index)}
              className={`font-emoji w-6 h-6 rounded-md text-xs flex items-center justify-center transition-all ${
                skinTone === tone.index
                  ? 'ring-2 ring-primary bg-primary/10'
                  : 'hover:bg-surface-container'
              }`}
            >
              {tone.swatch}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};
