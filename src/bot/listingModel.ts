import { LISTING_PAGE_SIZE } from '@/config/constants.ts';
import type { Page } from '@/realdebrid/types.ts';

export const LISTINGS = {
	t: { title: '📥 Torrents', empty: '❌ Nenhum torrent encontrado.', entries: 'torrent' },
	d: { title: '📦 Downloads', empty: '❌ Nenhum download encontrado.', entries: 'download' },
	i: { title: '⏳ Torrents incompletos', empty: '✅ Nenhum torrent incompleto.', entries: 'torrent' },
	st: { title: '📥 Torrents encontrados', empty: '❌ Nenhum torrent encontrado para esta busca.', entries: 'torrent' },
	sd: { title: '📦 Downloads encontrados', empty: '❌ Nenhum download encontrado para esta busca.', entries: 'download' },
} as const;

export type ListingKind = keyof typeof LISTINGS;

export function isListingKind(candidate: string): candidate is ListingKind {
	return Object.hasOwn(LISTINGS, candidate);
}

/** Listing kind carried in callback data; the navigation patterns only match known kinds, so the throw is a defensive guard. */
export function listingKind(candidate: string): ListingKind {
	if (!isListingKind(candidate)) throw new Error(`Unknown listing kind in callback data: ${candidate}`);
	return candidate;
}

/** Where a button leads back to: a page of a listing. All the state lives in the callback data. */
export interface Location {
	readonly kind: ListingKind;
	readonly page: number;
	readonly query: string;
}

/**
 * Telegram limits callback data to 64 bytes. Even with a compound TorBox id (`x:ry:st:1:tb:<19 digits>:`),
 * a search text up to this size always fits next to it; a longer one cannot be carried by the buttons.
 */
export const MAX_QUERY_BYTES = 28;

export function fitsInButtons(query: string): boolean {
	return new TextEncoder().encode(query).length <= MAX_QUERY_BYTES;
}

function suffix({ query }: Location): string {
	return query ? `:${query}` : '';
}

export const pageData = (location: Location): string => `p:${location.kind}:${location.page}${suffix(location)}`;
export const entryData = (action: string, location: Location, id: string): string => `${action}:${location.kind}:${location.page}:${id}${suffix(location)}`;

export function slicePage<T>(items: readonly T[], page: number): Page<T> {
	return { items: items.slice((page - 1) * LISTING_PAGE_SIZE, page * LISTING_PAGE_SIZE), total: items.length };
}
