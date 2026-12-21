import { Composer, type Context, InlineKeyboard } from 'grammy';
import type { BotDependencies } from '@/bot/createBot.ts';
import { replySearch } from '@/bot/handlers/library.ts';
import { downloadLinksButton, progressButton, removeTorrentButton, replyEntries, torrentEntry } from '@/bot/handlers/listings.ts';
import { entryData } from '@/bot/listingModel.ts';
import { describeError, editHtml, replyHtml } from '@/bot/messaging.ts';
import { escapeHtml } from '@/bot/views/html.ts';
import { bundleSummary, IngestionProgressView, individualSummary } from '@/bot/views/ingestion.ts';
import { torrentCard } from '@/bot/views/library.ts';
import { formatRef } from '@/providers/model.ts';
import { toUnifiedTorrent } from '@/realdebrid/model.ts';
import { type IngestionEvent, type IngestionResult, MAGNET_PATTERN, PendingTorrentError, type TorrentSource } from '@/services/TorrentIngestionService.ts';
import { downloadTelegramFile } from '@/telegram/files.ts';
import { torboxRef } from '@/torbox/model.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';

/** Minimum spacing between edits of the progress message. */
const MIN_PROGRESS_INTERVAL_MS = 2000;

const RD_READY_TITLE = '✅ Já disponível no cache do Real-Debrid';

/** Ask which provider(s) should receive a magnet or `.torrent` sent while both are configured. */
async function promptDestination(ctx: Context): Promise<void> {
	const keyboard = new InlineKeyboard()
		.text('📥 Real-Debrid', 'dest:rd')
		.text('🌐 TorBox', 'dest:tb')
		.row()
		.text('🔀 Ambos', 'dest:both')
		.text('❌ Cancelar', 'dest:no');
	await replyHtml(
		ctx,
		'📥 <b>Para onde enviar este torrent?</b>\n\n• Real-Debrid: expande pacotes de jogos um arquivo por torrent\n• TorBox: pacote único, sem ZIP, permite baixar fora do cache\n• Ambos: envia aos dois de forma independente\n\nVálido por 15 minutos.',
		keyboard,
		ctx.message?.message_id,
	);
}

export interface StatusTarget {
	readonly chatId: number;
	readonly messageId: number;
}

/**
 * Run the Real-Debrid ingestion strategy (per-file expansion for game packs, bundle otherwise),
 * reporting progress on a status message and replying with the outcome.
 */
export async function runRealDebridIngestion(
	ctx: Context,
	source: TorrentSource,
	dependencies: BotDependencies,
	options: { target?: StatusTarget; heading?: string } = {},
): Promise<void> {
	const { ingestion } = dependencies;
	if (!ingestion) throw new UserFacingError('O Real-Debrid não está configurado neste bot.');
	const multiple = dependencies.providers.length > 1;
	const prefix = options.heading ? `${options.heading}: ` : '';
	const status = options.target
		? { chat: { id: options.target.chatId }, message_id: options.target.messageId }
		: await ctx.reply(`${prefix}🔎 Analisando o torrent…`);
	const updateStatus = (html: string) => editHtml(ctx, status.chat.id, status.message_id, html);
	const progress = new IngestionProgressView();
	let lastEditAt = 0;

	const reportProgress = async (event: IngestionEvent) => {
		const html = progress.render(event);
		if (event.type === 'file-started' || Date.now() - lastEditAt < MIN_PROGRESS_INTERVAL_MS) return;
		lastEditAt = Date.now();
		await updateStatus(`${prefix}${html}`);
	};

	let result: IngestionResult;
	try {
		result = await ingestion.ingest(source, reportProgress);
	} catch (error) {
		await updateStatus(`${prefix}❌ Não foi possível concluir a adição do torrent.`);
		if (error instanceof PendingTorrentError) {
			await replyHtml(ctx, `⏳ ${escapeHtml(error.message)}`, removeTorrentButton({ provider: 'rd', id: error.torrentId }, progressButton(), multiple));
			return;
		}
		throw error;
	}

	await updateStatus(`${prefix}✅ Processamento concluído.`);
	try {
		const { ready } = result;
		if (result.strategy === 'bundle') {
			if (ready.length === 0) {
				await replyHtml(ctx, bundleSummary(result.torrent), downloadLinksButton({ provider: 'rd', id: result.torrent.id }, progressButton(), multiple));
			}
		} else {
			const complete = result.failed.length === 0 && result.skipped.length === 0;
			const inProgress = result.added.length > ready.length;
			if (!complete || inProgress || ready.length === 0) {
				await replyHtml(ctx, individualSummary(result, describeError), inProgress ? progressButton() : undefined);
			}
		}
		if (ready.length > 0) {
			await replyEntries(
				ctx,
				multiple ? `${RD_READY_TITLE} (Real-Debrid)` : RD_READY_TITLE,
				ready.map((torrent) => torrentEntry(toUnifiedTorrent(torrent))),
				multiple,
			);
		}
	} catch (error) {
		console.error('[INGESTION] Real-Debrid write succeeded, but delivering the summary to Telegram failed:', error);
	}
}

/** Run the TorBox single-package ingestion and reply with its card and follow/download/remove buttons. */
export async function runTorBoxIngestion(ctx: Context, source: TorrentSource, dependencies: BotDependencies): Promise<void> {
	const { torboxIngestion } = dependencies;
	if (!torboxIngestion) throw new UserFacingError('O TorBox não está configurado neste bot.');
	const multiple = dependencies.providers.length > 1;
	const result = await torboxIngestion.ingest(source);
	const { torrent } = result;
	const ref = torboxRef(torrent);
	const card = torrentCard(torrent, { showProvider: multiple });

	try {
		const encodedId = formatRef(ref, multiple);
		if (result.kind === 'queued') {
			const keyboard = new InlineKeyboard()
				.text('🔄 Acompanhar fila', entryData('x:vw', { kind: 'i', page: 1, query: '' }, encodedId))
				.text('🗑️ Remover', entryData('x:rm', { kind: 'i', page: 1, query: '' }, encodedId));
			await replyHtml(ctx, `🕒 <b>Torrent na fila do TorBox</b>\n\n${card}`, keyboard);
			return;
		}

		if (torrent.ready) {
			const keyboard = downloadLinksButton(ref, new InlineKeyboard(), multiple);
			keyboard.text('🗑️ Remover', entryData('x:rm', { kind: 't', page: 1, query: '' }, encodedId));
			await replyHtml(ctx, `✅ <b>Já disponível no cache do TorBox!</b>\n\n${card}`, keyboard);
			return;
		}

		const keyboard = new InlineKeyboard()
			.text('🔄 Acompanhar', entryData('x:vw', { kind: 'i', page: 1, query: '' }, encodedId))
			.text('🗑️ Remover', entryData('x:rm', { kind: 'i', page: 1, query: '' }, encodedId));
		await replyHtml(ctx, `📥 <b>Torrent adicionado ao TorBox (pacote único)!</b>\n\n${card}`, keyboard);
	} catch (error) {
		console.error('[INGESTION] TorBox write succeeded, but delivering the summary to Telegram failed:', error);
	}
}

/** Everything the user can send that is not a known command: `.torrent` files, magnet links and search text. */
export function ingestionHandlers(dependencies: BotDependencies): Composer<Context> {
	const { config, fetch, providers } = dependencies;
	const composer = new Composer<Context>();

	composer.on('message:document', async (ctx) => {
		const document = ctx.message.document;
		if (!document.file_name?.toLowerCase().endsWith('.torrent')) {
			return void (await ctx.reply('❌ Envie apenas arquivos .torrent ou links magnet. Use /ajuda para mais informações.'));
		}
		if (providers.length > 1) return await promptDestination(ctx);
		const bytes = await downloadTelegramFile(ctx.api, config.botToken, document, fetch);
		if (providers[0] === 'tb') return await runTorBoxIngestion(ctx, { kind: 'file', bytes }, dependencies);
		await runRealDebridIngestion(ctx, { kind: 'file', bytes }, dependencies);
	});

	composer.on('message:text', async (ctx) => {
		const text = ctx.message.text.trim();
		const magnet = text.match(MAGNET_PATTERN)?.[0];
		if (magnet) {
			if (providers.length > 1) return await promptDestination(ctx);
			if (providers[0] === 'tb') return await runTorBoxIngestion(ctx, { kind: 'magnet', magnet }, dependencies);
			return await runRealDebridIngestion(ctx, { kind: 'magnet', magnet }, dependencies);
		}
		if (text.startsWith('/')) return void (await ctx.reply('❌ Comando desconhecido. Use /ajuda para ver os comandos disponíveis.'));
		await replySearch(ctx, text, dependencies);
	});

	return composer;
}
