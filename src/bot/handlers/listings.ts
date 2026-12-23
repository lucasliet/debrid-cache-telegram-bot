import { Composer, type Context, InlineKeyboard } from 'grammy';
import type { BotDependencies } from '@/bot/createBot.ts';
import { replyTorBoxDownload, torboxDownloadScreen, torboxEntryScreen, torboxHandlers } from '@/bot/handlers/torbox.ts';
import { entryData, fitsInButtons, LISTINGS, type ListingKind, type Location, listingKind, pageData, slicePage } from '@/bot/listingModel.ts';
import { answerSilently, replyBlocks } from '@/bot/messaging.ts';
import { requireRealDebrid } from '@/bot/middleware.ts';
import { claimPrompt, consumePrompt, updatePrompt } from '@/bot/prompts.ts';
import { bold } from '@/bot/views/html.ts';
import { downloadCard, providerFailureNotice, streamBlocks, torrentCard, unrestrictedLinkCard } from '@/bot/views/library.ts';
import { LISTING_PAGE_SIZE, TELEGRAM_MESSAGE_LIMIT } from '@/config/constants.ts';
import { formatRef, parseCallbackRef, type UnifiedTorrent } from '@/providers/model.ts';
import { toUnifiedTorrent } from '@/realdebrid/model.ts';
import type { Download, Page, UnrestrictedLink } from '@/realdebrid/types.ts';
import { queuedToUnifiedTorrent, torboxRef, toUnifiedTorrent as torboxToUnified } from '@/torbox/model.ts';
import type { Sleep } from '@/util/sleep.ts';

type Entry = { readonly type: 'torrent'; readonly item: UnifiedTorrent } | { readonly type: 'download'; readonly item: Download };

/** Builds the torrent half of an `Entry`, so callers hand over items without crossing the union. */
export const torrentEntry = (item: UnifiedTorrent): Extract<Entry, { type: 'torrent' }> => ({ type: 'torrent', item });

/** Builds the download half of an `Entry`. */
export const downloadEntry = (item: Download): Extract<Entry, { type: 'download' }> => ({ type: 'download', item });

interface Screen {
	readonly text: string;
	readonly keyboard?: InlineKeyboard;
}

const HTML_OPTIONS = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } } as const;

const PAGE_PATTERN = /^p:(t|d|i|st|sd):(\d+)(?::([\s\S]*))?$/;
const REFRESH_LIST_PATTERN = /^r:(t|i|st):(\d+)(?::([\s\S]*))?$/;
const ENTRY_PATTERN = /^(o|x:dl|x:vw|x:sm|x:rm|x:ry):(t|d|i|st|sd):(\d+):((?:(?:rd|tb|tbq):)?[^:]+)(?::([\s\S]*))?$/;
const NOOP = 'noop';

/** Buttons that do not belong to a listing: they act on an id alone and answer with a new message. */
const SHOW_INCOMPLETE = 'n:i';
const CANCEL_DELETE = 'x:cx';
const DOWNLOAD_LINKS_PATTERN = /^g:((?:(?:rd|tb|tbq):)?[^:]+)$/;
const STREAM_PATTERN = /^s:([^:]+)$/;

function entryRef(entry: Entry, multipleProviders: boolean): string {
	return entry.type === 'torrent' ? formatRef(entry.item, multipleProviders) : entry.item.id;
}

const asTorrents = (page: Page<UnifiedTorrent>, failures: Parameters<typeof providerFailureNotice>[0] = []): Page<Entry> & { failures: typeof failures } => ({
	total: page.total,
	items: page.items.map((item) => ({ type: 'torrent', item })),
	failures,
});

const asDownloads = (page: Page<Download>): Page<Entry> & { failures: [] } => ({
	total: page.total,
	items: page.items.map((item) => ({ type: 'download', item })),
	failures: [],
});

/** Load one page of a listing, optionally bypassing TorBox's server-side cache. */
async function loadPage(
	dependencies: BotDependencies,
	{ kind, page, query }: Location,
	options: { bypassCache?: boolean } = {},
): Promise<Page<Entry> & { failures: Parameters<typeof providerFailureNotice>[0] }> {
	const { library } = dependencies;
	switch (kind) {
		case 't': {
			const result = await library.listTorrents(page, LISTING_PAGE_SIZE, options);
			return asTorrents(result, result.failures);
		}
		case 'd':
			return asDownloads(await requireRealDebrid(dependencies, '/status_download').listDownloads(page, LISTING_PAGE_SIZE));
		case 'i': {
			const result = await library.listIncompleteTorrents(options);
			return asTorrents(slicePage(result.items, page), result.failures);
		}
		case 'st': {
			const result = await library.findTorrents(query, options);
			return asTorrents(slicePage(result.items, page), result.failures);
		}
		case 'sd':
			requireRealDebrid(dependencies, '/status_download');
			return asDownloads(slicePage(await library.findDownloads(query), page));
	}
}

function card(entry: Entry, showProvider: boolean, nameBudget?: number): string {
	const options = { showProvider, nameBudget };
	return entry.type === 'torrent' ? torrentCard(entry.item, options) : downloadCard(entry.item, options);
}

/**
 * Numbered cards sized to fit one Telegram message. Binary-searches the largest post-escape name budget
 * whose full page (header, ids, status, speed, seeders and numbering included) fits 4096 characters.
 */
function numberedCards(header: string, entries: readonly Entry[], showProvider: boolean): string {
	const numbered = entries.length > 1;
	const compose = (nameBudget: number) =>
		[
			header,
			...entries.map((entry, index) => {
				const body = card(entry, showProvider, nameBudget);
				return numbered ? `${bold(`${index + 1}.`)} ${body}` : body;
			}),
		].join('\n\n');

	if (compose(600).length <= TELEGRAM_MESSAGE_LIMIT) return compose(600);
	let low = 1;
	let high = 600;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (compose(mid).length <= TELEGRAM_MESSAGE_LIMIT) low = mid;
		else high = mid - 1;
	}
	return compose(low);
}

/** One row of action buttons per entry, labelled with the entry's number, so every action is one tap away. */
function addActionRows(keyboard: InlineKeyboard, entries: readonly Entry[], location: Location, multipleProviders: boolean): void {
	for (const [index, entry] of entries.entries()) {
		const number = entries.length > 1 ? ` ${index + 1}` : '';
		const id = entryRef(entry, multipleProviders);

		keyboard.text(`🗑️ Deletar${number}`, entryData('x:rm', location, id));
		if (entry.type === 'torrent') {
			if (entry.item.ready) keyboard.text(`⬇️ Baixar${number}`, entryData('x:dl', location, id));
			else if (entry.item.provider === 'tb') keyboard.text(`🔄 Acompanhar${number}`, entryData('x:vw', location, id));
		} else {
			keyboard.url(`⬇️ Baixar${number}`, entry.item.download);
			if (entry.item.streamable === 1) keyboard.text(`🎥 Stream${number}`, entryData('x:sm', location, id));
		}
		keyboard.row();
	}
}

/** First page already loaded (e.g. by a literal search), so rendering it does not query the providers twice. */
export interface PrefetchedPage {
	readonly items: readonly Entry[];
	readonly total: number;
}

/** Build one page of a listing, clamping the page to what exists (the library may have shrunk since the buttons were drawn). */
async function listingScreen(
	dependencies: BotDependencies,
	requested: Location,
	options: { bypassCache?: boolean; prefetched?: PrefetchedPage } = {},
): Promise<Screen | undefined> {
	const multiple = dependencies.providers.length > 1;
	let location = { ...requested, page: Math.max(1, requested.page) };
	let items: Entry[];
	let total: number;
	let failures: Parameters<typeof providerFailureNotice>[0] = [];

	if (options.prefetched && location.page === 1) {
		items = [...options.prefetched.items];
		total = options.prefetched.total;
	} else {
		({ items, total, failures } = await loadPage(dependencies, location, options));
		if (items.length === 0 && (total > 0 || (location.page > 1 && failures.length === 0))) {
			if (total === 0) {
				// Real-Debrid answers an out-of-range page with HTTP 204 and no X-Total-Count header.
				location = { ...location, page: 1 };
				({ items, total, failures } = await loadPage(dependencies, location, options));
			}
			const lastPage = Math.max(1, Math.ceil(total / LISTING_PAGE_SIZE));
			if (total > 0 && location.page !== lastPage) {
				location = { ...location, page: lastPage };
				({ items, total, failures } = await loadPage(dependencies, location, options));
			}
		}
	}
	const totalPages = Math.max(1, Math.ceil(total / LISTING_PAGE_SIZE));
	if (items.length === 0 && failures.length > 0) {
		return { text: `❌ Não foi possível carregar a listagem.\n\n${providerFailureNotice(failures)}` };
	}
	if (items.length === 0) return undefined;

	const { kind, page, query } = location;
	const fits = fitsInButtons(query);
	const anchor: Location = fits ? location : { kind: LISTINGS[kind].entries === 'torrent' ? 't' : 'd', page: 1, query: '' };

	const header = [bold(`${LISTINGS[kind].title} (${total})`)];
	if (totalPages > 1) header.push(fits ? `Página ${page} de ${totalPages}` : 'Mostrando os 10 primeiros: a busca é longa demais para paginar, refine o termo.');
	if (items.length > 1) header.push('Os botões abaixo agem sobre o item de mesmo número.');
	const notice = providerFailureNotice(failures);
	if (notice) header.push(notice);

	const keyboard = new InlineKeyboard();
	addActionRows(keyboard, items, anchor, multiple);
	if (totalPages > 1 && fits) {
		if (page > 1) keyboard.text('⏮', pageData({ kind, page: 1, query })).text('◀️', pageData({ kind, page: page - 1, query }));
		keyboard.text(`${page}/${totalPages}`, NOOP);
		if (page < totalPages) keyboard.text('▶️', pageData({ kind, page: page + 1, query })).text('⏭', pageData({ kind, page: totalPages, query }));
		keyboard.row();
	}
	if (dependencies.providers.includes('tb') && (kind === 't' || kind === 'i' || kind === 'st') && fits) {
		keyboard.text('🔄 Atualizar lista', `r:${kind}:${page}${query ? `:${query}` : ''}`);
	}

	return { text: numberedCards(header.join('\n'), items, multiple), keyboard };
}

/** Find an entry on the page it was listed in, or by its provider-qualified id when the page has shifted since. */
async function findEntry(dependencies: BotDependencies, location: Location, rawId: string, options: { fresh?: boolean } = {}): Promise<Entry | undefined> {
	if (LISTINGS[location.kind].entries === 'download') {
		if (!options.fresh) {
			const onDownloadPage = (await loadPage(dependencies, location)).items.find((entry) => entry.item.id === rawId);
			if (onDownloadPage) return onDownloadPage;
		}
		const item = (await dependencies.realDebrid?.listAllDownloads())?.find((download) => download.id === rawId);
		return item && { type: 'download', item };
	}

	const ref = parseCallbackRef(rawId, dependencies.providers);
	if (!options.fresh) {
		const onPage = (await loadPage(dependencies, location)).items.find(
			(entry) =>
				entry.type === 'torrent' &&
				entry.item.provider === ref.provider &&
				entry.item.id === ref.id &&
				(ref.provider !== 'tb' || entry.item.queued === (ref.queued === true)),
		);
		if (onPage) return onPage;
	}

	if (ref.provider === 'rd') {
		const torrent = (await dependencies.realDebrid?.listAllTorrents())?.find((candidate) => candidate.id === ref.id);
		return torrent && { type: 'torrent', item: toUnifiedTorrent(torrent) };
	}

	const found = await dependencies.library.getTorBoxEntry(ref, { bypassCache: true });
	if (!found) return undefined;
	return { type: 'torrent', item: found.kind === 'active' ? torboxToUnified(found.torrent) : queuedToUnifiedTorrent(found.entry) };
}

/** One entry with its actions as buttons. Kept for the numbered buttons of listings sent before the actions moved into the list. */
async function entryScreen(dependencies: BotDependencies, entry: Entry, location: Location): Promise<Screen> {
	if (entry.type === 'torrent' && entry.item.provider === 'tb') {
		return torboxEntryScreen(dependencies, torboxRef(entry.item), location);
	}

	const multiple = dependencies.providers.length > 1;
	const keyboard = new InlineKeyboard();
	const id = entryRef(entry, multiple);
	keyboard.text('🗑️ Deletar', entryData('x:rm', location, id));
	if (entry.type === 'torrent') {
		if (entry.item.ready) keyboard.text('⬇️ Baixar', entryData('x:dl', location, id));
	} else {
		keyboard.url('⬇️ Baixar', entry.item.download);
		if (entry.item.streamable === 1) keyboard.text('🎥 Stream', entryData('x:sm', location, id));
	}
	keyboard.row().text('↩️ Voltar à lista', pageData(location));
	return { text: card(entry, multiple), keyboard };
}

/** Deleting cannot be undone, so the button asks before doing it on a dedicated single-use confirmation message. */
function confirmDeletionScreen(entry: Entry, location: Location, multiple: boolean): Screen {
	const keyboard = new InlineKeyboard().text('✅ Sim, deletar', entryData('x:ry', location, entryRef(entry, multiple))).text('❌ Cancelar', CANCEL_DELETE);
	let warning: string;
	if (entry.type === 'download') warning = '⚠️ Deletar este download? Esta ação não pode ser desfeita.';
	else if (entry.item.provider === 'tb') {
		warning = entry.item.queued
			? '⚠️ Remover este item da fila do TorBox? Esta ação não pode ser desfeita.'
			: '⚠️ Deletar este torrent no TorBox? O pacote inteiro (todos os arquivos) será apagado. Esta ação não pode ser desfeita.';
	} else warning = '⚠️ Deletar este torrent? Esta ação não pode ser desfeita.';
	return { text: `${card(entry, multiple)}\n\n${bold(warning)}`, keyboard };
}

/** Button that lists, in a new message, the torrents still in progress. */
export function progressButton(keyboard = new InlineKeyboard()): InlineKeyboard {
	return keyboard.text('⏳ Ver progresso', SHOW_INCOMPLETE);
}

/** Button that opens the download links (Real-Debrid) or file picker (TorBox) of a torrent. */
export function downloadLinksButton(ref: Parameters<typeof formatRef>[0], keyboard = new InlineKeyboard(), multipleProviders = false): InlineKeyboard {
	return keyboard.text('⬇️ Baixar', `g:${formatRef(ref, multipleProviders)}`);
}

/** Button that asks to delete a torrent the user was just told about; it reuses the confirmation of the listings. */
export function removeTorrentButton(ref: Parameters<typeof formatRef>[0], keyboard = new InlineKeyboard(), multipleProviders = false): InlineKeyboard {
	return keyboard.text('🗑️ Remover', entryData('x:rm', { kind: 'i', page: 1, query: '' }, formatRef(ref, multipleProviders)));
}

/** Reply with direct download links, with one streaming button per streamable file. */
export async function replyDownloadLinks(ctx: Context, title: string, files: readonly UnrestrictedLink[], sleep: Sleep): Promise<void> {
	const numbered = files.length > 1;
	const keyboard = new InlineKeyboard();
	for (const [index, file] of files.entries()) {
		if (file.streamable === 1) keyboard.text(numbered ? `🎥 Stream ${index + 1}` : '🎥 Stream', `s:${file.id}`).row();
	}
	const blocks = [bold(title), ...files.map((file, index) => unrestrictedLinkCard(file, numbered ? index + 1 : undefined))];
	await replyBlocks(ctx, blocks, sleep, keyboard.inline_keyboard.flat().length > 0 ? keyboard : undefined);
}

async function replyStreamLinks(ctx: Context, dependencies: BotDependencies, downloadId: string): Promise<void> {
	const blocks = streamBlocks(await requireRealDebrid(dependencies, '/stream').getTranscodeLinks(downloadId));
	if (blocks.length === 0) return void (await ctx.answerCallbackQuery({ text: 'Nenhum link de streaming disponível.', show_alert: true }));
	await replyBlocks(ctx, [bold('🎥 Links de streaming'), ...blocks], dependencies.sleep);
	await ctx.answerCallbackQuery();
}

async function replyListingAt(
	ctx: Context,
	dependencies: BotDependencies,
	location: Location,
	options: { bypassCache?: boolean; prefetched?: PrefetchedPage } = {},
): Promise<void> {
	const screen = await listingScreen(dependencies, location, options);
	if (!screen) return void (await ctx.reply(LISTINGS[location.kind].empty));
	await ctx.reply(screen.text, { ...HTML_OPTIONS, reply_markup: screen.keyboard });
}

/** Reply with the first page of a listing, optionally reusing entries already fetched by a search. */
export function replyListing(ctx: Context, dependencies: BotDependencies, kind: ListingKind, query = '', prefetched?: PrefetchedPage): Promise<void> {
	return replyListingAt(ctx, dependencies, { kind, page: 1, query }, { prefetched });
}

/** Legacy confirmation screens sent before `x:cx` used a `p:` button to cancel alongside `x:ry:`. */
function isLegacyDeleteConfirmation(ctx: Context): boolean {
	const message = ctx.callbackQuery?.message;
	if (!message || !('reply_markup' in message)) return false;
	return Boolean(
		message.reply_markup?.inline_keyboard.some((row) => row.some((button) => 'callback_data' in button && button.callback_data.startsWith('x:ry:'))),
	);
}

/** Reply with a fixed set of entries (such as AI suggestions), each one openable by its number. */
export async function replyEntries(
	ctx: Context,
	title: string,
	entries: readonly Extract<Entry, { type: 'torrent' }>[],
	multipleProviders?: boolean,
): Promise<void>;
export async function replyEntries(
	ctx: Context,
	title: string,
	entries: readonly Extract<Entry, { type: 'download' }>[],
	multipleProviders?: boolean,
): Promise<void>;
export async function replyEntries(ctx: Context, title: string, entries: readonly Entry[], multipleProviders = false): Promise<void> {
	const visible = entries.slice(0, LISTING_PAGE_SIZE);
	const keyboard = new InlineKeyboard();
	const kind = visible[0]?.type === 'download' ? 'd' : 't';
	addActionRows(keyboard, visible, { kind, page: 1, query: '' }, multipleProviders);
	const header =
		visible.length > 1 ? `${bold(`${title} (${visible.length})`)}\nOs botões abaixo agem sobre o item de mesmo número.` : bold(`${title} (${visible.length})`);
	await ctx.reply(numberedCards(header, visible, multipleProviders), { ...HTML_OPTIONS, reply_markup: keyboard });
}

/** Replace the message the button belongs to. */
async function show(ctx: Context, screen: Screen): Promise<void> {
	try {
		await ctx.editMessageText(screen.text, { ...HTML_OPTIONS, reply_markup: screen.keyboard });
	} catch (error) {
		if (!(error instanceof Error && error.message.includes('message is not modified'))) throw error;
	}
}

async function showListing(ctx: Context, dependencies: BotDependencies, location: Location, options: { bypassCache?: boolean } = {}): Promise<void> {
	await show(ctx, (await listingScreen(dependencies, location, options)) ?? { text: LISTINGS[location.kind].empty });
}

function capturesOf(pattern: RegExp, data: string): RegExpExecArray {
	const match = pattern.exec(data);
	if (!match) throw new Error(`Callback data does not match ${pattern}: ${data}`);
	return match;
}

/** Handles every button of the listings by editing the message in place. */
export function listingNavigation(dependencies: BotDependencies): Composer<Context> {
	const { library, sleep } = dependencies;
	const composer = new Composer<Context>();
	const multiple = dependencies.providers.length > 1;

	composer.use(torboxHandlers(dependencies));
	composer.callbackQuery(NOOP, (ctx) => ctx.answerCallbackQuery());

	composer.callbackQuery(CANCEL_DELETE, async (ctx) => {
		await consumePrompt(ctx, '❌ Exclusão cancelada.');
		await answerSilently(ctx);
	});

	composer.callbackQuery(SHOW_INCOMPLETE, async (ctx) => {
		await replyListing(ctx, dependencies, 'i');
		await ctx.answerCallbackQuery();
	});

	composer.callbackQuery(DOWNLOAD_LINKS_PATTERN, async (ctx) => {
		const [, rawId] = capturesOf(DOWNLOAD_LINKS_PATTERN, ctx.callbackQuery.data);
		const ref = parseCallbackRef(rawId, dependencies.providers);
		if (ref.provider === 'tb') await replyTorBoxDownload(ctx, dependencies, ref);
		else await replyDownloadLinks(ctx, '📥 Links de download', await library.getDownloadLinks(ref.id), sleep);
		await ctx.answerCallbackQuery();
	});

	composer.callbackQuery(STREAM_PATTERN, async (ctx) => {
		requireRealDebrid(dependencies, '/stream');
		const [, downloadId] = capturesOf(STREAM_PATTERN, ctx.callbackQuery.data);
		await replyStreamLinks(ctx, dependencies, downloadId);
	});

	composer.callbackQuery(PAGE_PATTERN, async (ctx) => {
		const [, kind, page, query = ''] = capturesOf(PAGE_PATTERN, ctx.callbackQuery.data);
		const location: Location = { kind: listingKind(kind), page: Number(page), query };
		if (isLegacyDeleteConfirmation(ctx)) {
			if (await consumePrompt(ctx, '❌ Exclusão cancelada.')) {
				await replyListingAt(ctx, dependencies, location);
			}
			return await answerSilently(ctx);
		}
		await showListing(ctx, dependencies, location);
		await ctx.answerCallbackQuery();
	});

	composer.callbackQuery(REFRESH_LIST_PATTERN, async (ctx) => {
		const [, kind, page, query = ''] = capturesOf(REFRESH_LIST_PATTERN, ctx.callbackQuery.data);
		await showListing(ctx, dependencies, { kind: listingKind(kind), page: Number(page), query }, { bypassCache: true });
		await ctx.answerCallbackQuery({ text: '✅ Lista atualizada!' });
	});

	composer.callbackQuery(ENTRY_PATTERN, async (ctx) => {
		const [, action, kind, page, rawId, query = ''] = capturesOf(ENTRY_PATTERN, ctx.callbackQuery.data);
		const location: Location = { kind: listingKind(kind), page: Number(page), query };

		if (action === 'x:ry') {
			if (!(await claimPrompt(ctx))) return await answerSilently(ctx, 'Esta confirmação já foi processada.');
			const target = await findEntry(dependencies, location, rawId, { fresh: true });
			if (!target) {
				await updatePrompt(ctx, 'Este item não existe mais.');
				return await answerSilently(ctx, 'Este item não existe mais.');
			}
			const targetId = target.item.id;
			if (target.type === 'torrent' && target.item.provider === 'tb') await library.deleteTorBoxTorrent(torboxRef(target.item));
			else if (target.type === 'torrent') await library.deleteRealDebridTorrent(targetId);
			else await requireRealDebrid(dependencies, '/delete_download').deleteDownload(targetId);
			await updatePrompt(ctx, '✅ Deletado.');
			await replyListingAt(ctx, dependencies, location, { bypassCache: true });
			return await answerSilently(ctx, '✅ Deletado.');
		}

		const entry = await findEntry(dependencies, location, rawId);
		if (!entry) {
			await showListing(ctx, dependencies, location);
			return void (await ctx.answerCallbackQuery({ text: 'Este item não existe mais.' }));
		}

		const id = entry.item.id;
		const torrentRef = entry.type === 'torrent' ? (entry.item.provider === 'tb' ? torboxRef(entry.item) : { provider: 'rd' as const, id }) : undefined;

		switch (action) {
			case 'o':
				await show(ctx, await entryScreen(dependencies, entry, location));
				break;
			case 'x:rm': {
				const screen = confirmDeletionScreen(entry, location, multiple);
				const originId = ctx.callbackQuery.message?.message_id;
				await ctx.reply(screen.text, {
					...HTML_OPTIONS,
					reply_markup: screen.keyboard,
					reply_parameters: originId === undefined ? undefined : { message_id: originId },
				});
				break;
			}
			case 'x:vw':
				if (torrentRef?.provider !== 'tb') throw new Error('x:vw is only valid for TorBox entries');
				await show(ctx, await torboxEntryScreen(dependencies, torrentRef, location));
				break;
			case 'x:dl':
				if (torrentRef?.provider === 'tb') {
					const torrent = await library.getTorBoxTorrent(id, { bypassCache: true });
					await show(ctx, torboxDownloadScreen(dependencies, torrent, { origin: location }));
				} else {
					await replyDownloadLinks(ctx, '📥 Links de download', await library.getDownloadLinks(id), sleep);
				}
				break;
			case 'x:sm':
				requireRealDebrid(dependencies, '/stream');
				return await replyStreamLinks(ctx, dependencies, id);
		}
		await ctx.answerCallbackQuery();
	});

	return composer;
}
