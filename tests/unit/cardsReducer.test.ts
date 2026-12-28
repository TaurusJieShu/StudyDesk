import { describe, expect, it } from 'vitest';
import {
  cardsReducer,
  initialCardsState,
  type CardsUiState
} from '../../src/renderer/src/features/cards/cardsReducer';
import type { CardDto, CardsPayload } from '../../src/shared/ipc';

function card(id: string, anchorSeconds: number, note = ''): CardDto {
  return {
    id,
    day: '2026-12-24',
    created: '2026-12-24T20:30:45+08:00',
    source: 'webview',
    course: '数据结构',
    courseUrl: 'https://example.com/course',
    anchor: '0:10',
    anchorSeconds,
    image: '../../assets/2026-12-24/x.png',
    audio: null,
    captions: [],
    width: 100,
    height: 80,
    note,
    transcript: [],
    imageUrl: 'studydesk-asset://vault/assets/2026-12-24/x.png',
    audioUrl: null
  };
}

function payload(cards: CardDto[], currentCardId: string | null = null): CardsPayload {
  return { day: '2026-12-24', cards, currentCardId };
}

describe('cardsReducer', () => {
  it('loads cards and defaults the current card to the newest one', () => {
    const next = cardsReducer(initialCardsState, {
      type: 'cards/loaded',
      payload: payload([card('a', 10), card('b', 20)])
    });
    expect(next.cards).toHaveLength(2);
    expect(next.currentCardId).toBe('b');
    expect(next.drafts).toEqual({});
  });

  it('preserves unsaved drafts across live payload refreshes', () => {
    const loaded = cardsReducer(initialCardsState, {
      type: 'cards/loaded',
      payload: payload([card('a', 10)])
    });
    const typing = cardsReducer(loaded, { type: 'cards/draft', cardId: 'a', value: '写了一半' });
    const refreshed = cardsReducer(typing, {
      type: 'cards/loaded',
      payload: payload([card('a', 10, '')], 'a')
    });
    expect(refreshed.drafts.a).toBe('写了一半');
    expect(refreshed.cards[0]?.note).toBe('');
  });

  it('confirms a saved note and clears its draft', () => {
    const loaded = cardsReducer(initialCardsState, {
      type: 'cards/loaded',
      payload: payload([card('a', 10)])
    });
    const typing = cardsReducer(loaded, { type: 'cards/draft', cardId: 'a', value: '左 根 右' });
    const saved = cardsReducer(typing, {
      type: 'cards/confirmNote',
      cardId: 'a',
      note: '左 根 右'
    });
    expect(saved.cards[0]?.note).toBe('左 根 右');
    expect(saved.drafts.a).toBeUndefined();
  });

  it('selects an existing card and ignores unknown ids', () => {
    const loaded: CardsUiState = cardsReducer(initialCardsState, {
      type: 'cards/loaded',
      payload: payload([card('a', 10), card('b', 20)], 'b')
    });
    expect(cardsReducer(loaded, { type: 'cards/setCurrent', cardId: 'a' }).currentCardId).toBe('a');
    expect(cardsReducer(loaded, { type: 'cards/setCurrent', cardId: 'zzz' })).toBe(loaded);
  });

  it('drops drafts for cards that disappeared from disk', () => {
    const loaded = cardsReducer(initialCardsState, {
      type: 'cards/loaded',
      payload: payload([card('a', 10), card('b', 20)])
    });
    const typing = cardsReducer(loaded, { type: 'cards/draft', cardId: 'b', value: '临时' });
    const refreshed = cardsReducer(typing, {
      type: 'cards/loaded',
      payload: payload([card('a', 10)], 'a')
    });
    expect(refreshed.drafts).toEqual({});
    expect(refreshed.cards).toHaveLength(1);
  });

  it('toggles transcript expansion per card and keeps it across refreshes', () => {
    const loaded = cardsReducer(initialCardsState, {
      type: 'cards/loaded',
      payload: payload([card('a', 10), card('b', 20)])
    });
    const expanded = cardsReducer(loaded, { type: 'cards/toggleExpanded', cardId: 'a' });
    expect(expanded.expanded.a).toBe(true);
    expect(expanded.expanded.b).toBeUndefined();
    const refreshed = cardsReducer(expanded, {
      type: 'cards/loaded',
      payload: payload([card('a', 10), card('b', 20)], 'b')
    });
    expect(refreshed.expanded.a).toBe(true);
    const collapsed = cardsReducer(refreshed, { type: 'cards/toggleExpanded', cardId: 'a' });
    expect(collapsed.expanded.a).toBeUndefined();
    expect(cardsReducer(refreshed, { type: 'cards/toggleExpanded', cardId: 'nope' })).toBe(
      refreshed
    );
  });
});
