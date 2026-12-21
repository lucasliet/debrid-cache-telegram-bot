import { Composer, type Context, InlineKeyboard } from 'grammy';
import type { BotDependencies } from '@/bot/createBot.ts';
import { type Location, pageData } from '@/bot/listingModel.ts';
import { bold, escapeHtml, truncate } from '@/bot/views/html.ts';
import { torboxFileCard, torrentCard } from '@/bot/views/library.ts';
import { type ProviderRef, parseRef } from '@/providers/model.ts';
import { queuedToUnifiedTorrent, toUnifiedTorrent } from '@/torbox/model.ts';
import type { TorBoxTorrent } from '@/torbox/TorBoxClient.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';

/** Files shown per page of the TorBox file picker (each button carries its file name). */
export const TORBOX_FILES_PER_PAGE = 8;

const FILES_PATTERN = /^tbf:(t|i|st|x):(\d+):(\d+):(\d+)(?::([\s\S]*))?$/;
const FILE_LINK_PATTERN = /^tbd:tb:(\d+):(\d+)$/;
const REFRESH_PATTERN = /^tbr:(t|i|st|x):(\d+):(tb|tbq):(\d+)(?::([\s\S]*))?$/;

export const HTML_VIEW_OPTIONS = { parse_mode: 'HTML', link_preview_options: { is_disabled: true } } as const;

/** Where a TorBox detail screen was opened from (`undefined` when standalone, e.g. `/download tb:1`). */
export type ScreenOrigin = Location | undefined;

function querySuffix(origin: ScreenOrigin): string {
	return origin?.query ? `:${origin.query}` : '';
}

function parseOrigin(kind: string, page: string, query: string | undefined): ScreenOrigin {
	return kind === 'x' ? undefined : { kind: kind as Location['kind'], page: Number(page), query: query ?? '' };
}

export function torboxFilesData(ref: ProviderRef, filePage: number, origin?: ScreenOrigin): string {
	return `tbf:${origin?.kind ?? 'x'}:${origin?.page ?? 1}:${ref.id}:${filePage}${querySuffix(origin)}`;
}

export function torboxFileLinkData(ref: ProviderRef, fileId: number): string {
	return `tbd:tb:${ref.id}:${fileId}`;
}

export function torboxRefreshData(ref: ProviderRef, origin?: ScreenOrigin): string {
	return `tbr:${origin?.kind ?? 'x'}:${origin?.page ?? 1}:${ref.queued ? 'tbq' : 'tb'}:${ref.id}${querySuffix(origin)}`;
}

function sliceFiles<T>(items: readonly T[], page: number): { items: T[]; totalPages: number; page: number } {
	const totalPages = Math.max(1, Math.ceil(items.length / TORBOX_FILES_PER_PAGE));
	const clamped = Math.min(Math.max(1, page), totalPages);
	return {
		items: items.slice((clamped - 1) * TORBOX_FILES_PER_PAGE, clamped * TORBOX_FILES_PER_PAGE),
		totalPages,
		page: clamped,
	};
}

/** Render one active TorBox torrent's card with per-file download buttons, on-demand refresh and back navigation. */
export function torboxDetailScreen(
	dependencies: BotDependencies,
	torrent: TorBoxTorrent,
	options: { origin?: ScreenOrigin; filePage?: number } = {},
): { text: string; keyboard: InlineKeyboard } {
	const unified = toUnifiedTorrent(torrent);
	const ref: ProviderRef = { provider: 'tb', id: unified.id };
	const files = torrent.files ?? [];
	const lines = [
		torrentCard(unified, { showProvider: dependencies.providers.length > 1 }),
		`${bold('📦 Arquivos:')} ${files.length > 0 ? files.length : 'indisponíveis no momento'}`,
	];
	const keyboard = new InlineKeyboard();

	if (files.length > 0) {
		const slice = sliceFiles(files, options.filePage ?? 1);
		if (slice.totalPages > 1) lines.push(`Arquivos ${slice.page}/${slice.totalPages}:`);
		for (const [index, file] of slice.items.entries()) {
			const position = (slice.page - 1) * TORBOX_FILES_PER_PAGE + index + 1;
			lines.push(torboxFileCard(file, position, 220));
			keyboard.text(`⬇️ ${position}. ${truncate(file.name, 45)}`, torboxFileLinkData(ref, file.id)).row();
		}
		if (slice.totalPages > 1) {
			if (slice.page > 1) keyboard.text('◀️', torboxFilesData(ref, slice.page - 1, options.origin));
			keyboard.text(`${slice.page}/${slice.totalPages}`, 'noop');
			if (slice.page < slice.totalPages) keyboard.text('▶️', torboxFilesData(ref, slice.page + 1, options.origin));
			keyboard.row();
		}
	} else if (!unified.ready) {
		lines.push('', 'Os arquivos ficam disponíveis para download assim que o torrent terminar (ou já estiver em cache).');
	}

	keyboard.text('🔄 Atualizar', torboxRefreshData(ref, options.origin));
	if (options.origin) keyboard.text('↩️ Voltar à lista', pageData(options.origin));
	return { text: lines.join('\n'), keyboard };
}

/** Render a TorBox entry strictly in its own namespace (active file picker or waiting-queue status). */
export async function torboxEntryScreen(
	dependencies: BotDependencies,
	ref: ProviderRef,
	origin?: ScreenOrigin,
): Promise<{ text: string; keyboard: InlineKeyboard }> {
	const found = await dependencies.library.getTorBoxEntry(ref, { bypassCache: true });
	if (!found) throw new UserFacingError('Este item não existe mais no TorBox.');
	if (found.kind === 'queued') {
		const unified = queuedToUnifiedTorrent(found.entry);
		const keyboard = new InlineKeyboard().text('🔄 Atualizar', torboxRefreshData(ref, origin));
		if (origin) keyboard.text('↩️ Voltar à lista', pageData(origin));
		const text = `${torrentCard(unified, { showProvider: dependencies.providers.length > 1 })}\n\nAinda aguardando na fila do TorBox.`;
		return { text, keyboard };
	}
	return torboxDetailScreen(dependencies, found.torrent, { origin });
}

function requireTorBoxRef(rawProvider: string, rawId: string, dependencies: BotDependencies): ProviderRef {
	const ref = parseRef(`${rawProvider}:${rawId}`, dependencies.providers);
	if (ref.provider !== 'tb') throw new UserFacingError('Esta ação é exclusiva de torrents do TorBox.');
	return ref;
}

/** Buttons and actions specific to TorBox torrents: per-file links and on-demand refresh. */
export function torboxHandlers(dependencies: BotDependencies): Composer<Context> {
	const composer = new Composer<Context>();

	composer.callbackQuery(FILES_PATTERN, async (ctx) => {
		const match = FILES_PATTERN.exec(ctx.callbackQuery.data);
		if (!match) throw new Error(`Invalid callback data: ${ctx.callbackQuery.data}`);
		const ref = requireTorBoxRef('tb', match[3], dependencies);
		const origin = parseOrigin(match[1], match[2], match[5]);
		const torrent = await dependencies.library.getTorBoxTorrent(ref.id, { bypassCache: true });
		const screen = torboxDetailScreen(dependencies, torrent, { origin, filePage: Number(match[4]) });
		await editIfChanged(ctx, screen.text, screen.keyboard);
		await ctx.answerCallbackQuery();
	});

	composer.callbackQuery(FILE_LINK_PATTERN, async (ctx) => {
		const match = FILE_LINK_PATTERN.exec(ctx.callbackQuery.data);
		if (!match) throw new Error(`Invalid callback data: ${ctx.callbackQuery.data}`);
		const ref = requireTorBoxRef('tb', match[1], dependencies);
		const fileId = Number(match[2]);
		const torrent = await dependencies.library.getTorBoxTorrent(ref.id, { bypassCache: true });
		const file = torrent.files?.find((candidate) => candidate.id === fileId);
		if (!file) throw new UserFacingError('Este arquivo não existe mais neste torrent do TorBox. Toque em Atualizar.');
		const url = await dependencies.library.getTorBoxFileLink(ref.id, fileId);
		await ctx.reply(
			`${torboxFileCard(file, undefined, 600)}\n${escapeHtml(url)}\n\n🔗 Link temporário do TorBox (válido por algumas horas para iniciar o download).`,
			HTML_VIEW_OPTIONS,
		);
		await ctx.answerCallbackQuery({ text: '✅ Link gerado!' });
	});

	composer.callbackQuery(REFRESH_PATTERN, async (ctx) => {
		const match = REFRESH_PATTERN.exec(ctx.callbackQuery.data);
		if (!match) throw new Error(`Invalid callback data: ${ctx.callbackQuery.data}`);
		const ref = requireTorBoxRef(match[3], match[4], dependencies);
		const origin = parseOrigin(match[1], match[2], match[5]);
		const screen = await torboxEntryScreen(dependencies, ref, origin);
		await editIfChanged(ctx, screen.text, screen.keyboard);
		await ctx.answerCallbackQuery({ text: '✅ Atualizado!' });
	});

	return composer;
}

async function editIfChanged(ctx: Context, text: string, keyboard: InlineKeyboard): Promise<void> {
	try {
		await ctx.editMessageText(text, { ...HTML_VIEW_OPTIONS, reply_markup: keyboard });
	} catch (error) {
		if (!(error instanceof Error && error.message.includes('message is not modified'))) throw error;
	}
}

/** Reply with a TorBox torrent's file picker (used by `/download tb:<id>` and the `g:` button). */
export async function replyTorBoxDownload(ctx: Context, dependencies: BotDependencies, ref: ProviderRef): Promise<void> {
	const found = await dependencies.library.getTorBoxEntry(ref, { bypassCache: true, allowNamespaceFallback: true });
	if (!found) throw new UserFacingError('Torrent não encontrado no TorBox. Ele pode ter sido removido.');
	if (found.kind === 'queued') {
		const screen = await torboxEntryScreen(dependencies, { provider: 'tb', id: String(found.entry.id), queued: true });
		return void (await ctx.reply(screen.text, { ...HTML_VIEW_OPTIONS, reply_markup: screen.keyboard }));
	}
	if (!found.torrent.files?.length) {
		throw new UserFacingError('Nenhum arquivo disponível para este torrent no TorBox. Ele já terminou de baixar?');
	}
	const screen = torboxDetailScreen(dependencies, found.torrent);
	await ctx.reply(screen.text, { ...HTML_VIEW_OPTIONS, reply_markup: screen.keyboard });
}
