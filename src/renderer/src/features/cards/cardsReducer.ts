import type { CardDto, CardsPayload } from '../../../../shared/ipc';

export interface CardsUiState {
  day: string;
  cards: CardDto[];
  currentCardId: string | null;
  drafts: Record<string, string>;
  expanded: Record<string, boolean>;
}

export const initialCardsState: CardsUiState = {
  day: '',
  cards: [],
  currentCardId: null,
  drafts: {},
  expanded: {}
};

export type CardsAction =
  | { type: 'cards/loaded'; payload: CardsPayload }
  | { type: 'cards/setCurrent'; cardId: string }
  | { type: 'cards/draft'; cardId: string; value: string }
  | { type: 'cards/confirmNote'; cardId: string; note: string }
  | { type: 'cards/clearDraft'; cardId: string }
  | { type: 'cards/toggleExpanded'; cardId: string };

/**
 * Audit #06 P1-03: a controlled IPC rejection is `{ ok: false, error }`, not a
 * card list. Validate the shape before it reaches the reducer so a rejected
 * non-Result channel can never throw `cards is not iterable`.
 */
export function normalizeCardsPayload(raw: unknown): CardsPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as { day?: unknown; cards?: unknown; currentCardId?: unknown };
  if (typeof record.day !== 'string' || !Array.isArray(record.cards)) return null;
  const cards = record.cards.filter(
    (card): card is CardDto =>
      Boolean(card) && typeof card === 'object' && typeof (card as { id?: unknown }).id === 'string'
  );
  const currentCardId = typeof record.currentCardId === 'string' ? record.currentCardId : null;
  return { day: record.day, cards, currentCardId };
}

/** Error text carried by a controlled rejection payload, if any. */
export function rejectionErrorMessage(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const error = (raw as { error?: unknown }).error;
  return typeof error === 'string' && error.trim() ? error.trim() : null;
}

function resolveCurrent(
  cardId: string | null,
  cards: CardDto[],
  fallback: string | null
): string | null {
  if (cardId && cards.some((card) => card.id === cardId)) return cardId;
  if (fallback && cards.some((card) => card.id === fallback)) return fallback;
  return cards.length > 0 ? (cards[cards.length - 1]?.id ?? null) : null;
}

export function cardsReducer(state: CardsUiState, action: CardsAction): CardsUiState {
  switch (action.type) {
    case 'cards/loaded': {
      const payload = normalizeCardsPayload(action.payload);
      if (!payload) return state;
      const { cards, day, currentCardId } = payload;
      const drafts: Record<string, string> = {};
      const expanded: Record<string, boolean> = {};
      for (const card of cards) {
        const pending = state.drafts[card.id];
        if (pending !== undefined) drafts[card.id] = pending;
        if (state.expanded[card.id]) expanded[card.id] = true;
      }
      return {
        day,
        cards,
        currentCardId: resolveCurrent(currentCardId, cards, state.currentCardId),
        drafts,
        expanded
      };
    }
    case 'cards/setCurrent': {
      if (!state.cards.some((card) => card.id === action.cardId)) return state;
      if (state.currentCardId === action.cardId) return state;
      return { ...state, currentCardId: action.cardId };
    }
    case 'cards/draft': {
      return { ...state, drafts: { ...state.drafts, [action.cardId]: action.value } };
    }
    case 'cards/confirmNote': {
      const drafts = { ...state.drafts };
      delete drafts[action.cardId];
      return {
        ...state,
        cards: state.cards.map((card) =>
          card.id === action.cardId ? { ...card, note: action.note } : card
        ),
        drafts
      };
    }
    case 'cards/clearDraft': {
      if (!(action.cardId in state.drafts)) return state;
      const drafts = { ...state.drafts };
      delete drafts[action.cardId];
      return { ...state, drafts };
    }
    case 'cards/toggleExpanded': {
      if (!state.cards.some((card) => card.id === action.cardId)) return state;
      const expanded = { ...state.expanded };
      if (expanded[action.cardId]) {
        delete expanded[action.cardId];
      } else {
        expanded[action.cardId] = true;
      }
      return { ...state, expanded };
    }
    default:
      return state;
  }
}
