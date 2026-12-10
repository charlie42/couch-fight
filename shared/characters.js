import {
  MAX_CHARACTERS,
  MAX_CHARACTER_NAME_LENGTH,
  MAX_CHARACTER_SUBTITLE_LENGTH,
  validateHexColor,
} from './validation.js';

export { MAX_CHARACTERS, validateHexColor };

const PALETTE = [
  '#8b5cf6',
  '#f59e0b',
  '#0ea5e9',
  '#ef4444',
  '#10b981',
  '#ec4899',
  '#14b8a6',
  '#f97316',
  '#6366f1',
  '#84cc16',
];

export const DEFAULT_CHARACTERS = [
  {
    id: 'carl-jung',
    name: 'Carl Jung',
    subtitle: 'Analytical Psychology',
    color: '#8b5cf6',
    initials: 'CJ',
    enabled: true,
  },
  {
    id: 'alfred-adler',
    name: 'Alfred Adler',
    subtitle: 'Individual Psychology',
    color: '#f59e0b',
    initials: 'AA',
    enabled: true,
  },
  {
    id: 'aaron-beck',
    name: 'Aaron Beck',
    subtitle: 'Cognitive Behavioral Therapy',
    color: '#0ea5e9',
    initials: 'AB',
    enabled: true,
  },
  {
    id: 'sigmund-freud',
    name: 'Sigmund Freud',
    subtitle: 'Psychoanalysis',
    color: '#ef4444',
    initials: 'SF',
    enabled: true,
  },
];

export const SUGGESTED_CHARACTERS = [
  { name: 'Carl Rogers', subtitle: 'Person-Centered Therapy' },
  { name: 'B.F. Skinner', subtitle: 'Radical Behaviorism' },
  { name: 'Jacques Lacan', subtitle: 'Structural Psychoanalysis' },
  { name: 'Karen Horney', subtitle: 'Neo-Freudian Psychoanalysis' },
  { name: 'Viktor Frankl', subtitle: 'Logotherapy' },
  { name: 'Irvin Yalom', subtitle: 'Existential Psychotherapy' },
  { name: 'Marsha Linehan', subtitle: 'Dialectical Behavior Therapy' },
  { name: 'Friedrich Nietzsche', subtitle: 'Philosophy (Wildcard)' },
];

export function makeInitials(name) {
  const parts = name
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return '??';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

export function slugify(name) {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || `guest-${Date.now()}`
  );
}

export function createCharacter({ name, subtitle = '', color, existingCharacters = [] }) {
  if (existingCharacters.length >= MAX_CHARACTERS) {
    throw new Error(`Maximum of ${MAX_CHARACTERS} characters allowed in a room`);
  }
  if (typeof name !== 'string') {
    throw new Error('Character name must be a string');
  }
  const cleanName = name.trim();
  if (!cleanName) {
    throw new Error('Character name is required');
  }
  if (cleanName.length > MAX_CHARACTER_NAME_LENGTH) {
    throw new Error(`Character name must be at most ${MAX_CHARACTER_NAME_LENGTH} characters`);
  }
  if (/[\r\n\0]/.test(cleanName)) {
    throw new Error('Character name contains invalid control characters');
  }

  if (subtitle !== undefined && subtitle !== null && typeof subtitle !== 'string') {
    throw new Error('Character subtitle must be a string');
  }
  const cleanSubtitle = typeof subtitle === 'string' ? subtitle.trim() : '';
  if (cleanSubtitle.length > MAX_CHARACTER_SUBTITLE_LENGTH) {
    throw new Error(`Character subtitle must be at most ${MAX_CHARACTER_SUBTITLE_LENGTH} characters`);
  }
  if (/[\r\n\0]/.test(cleanSubtitle)) {
    throw new Error('Character subtitle contains invalid control characters');
  }

  const usedColors = new Set(existingCharacters.map((c) => c.color));
  const chosenColor =
    color !== undefined && color !== null && color !== ''
      ? validateHexColor(color)
      : PALETTE.find((c) => !usedColors.has(c)) ||
        PALETTE[existingCharacters.length % PALETTE.length];

  let id = slugify(cleanName);
  if (existingCharacters.some((c) => c.id === id)) {
    id = `${id}-${Math.random().toString(36).slice(2, 6)}`;
  }

  return {
    id,
    name: cleanName,
    subtitle: cleanSubtitle || 'Guest Thinker',
    color: chosenColor,
    initials: makeInitials(cleanName),
    enabled: true,
  };
}
