import { Composer, type Context } from 'grammy';
import type { BotDependencies } from '@/bot/createBot.ts';
import { cleanByHandlers, startCleanBy } from '@/bot/handlers/cleanBy.ts';
import { downloadEntry, listingNavigation, replyDownloadLinks, replyEntries, replyListing, torrentEntry } from '@/bot/handlers/listings.ts';
import { replyTorBoxDownload } from '@/bot/handlers/torbox.ts';
import { DELAY_BETWEEN_MESSAGES_MS, describeError, replyBlocks, replyHtml } from '@/bot/messaging.ts';
import { requireArgument, requireRealDebrid } from '@/bot/middleware.ts';
import { bold, escapeHtml, truncate } from '@/bot/views/html.ts';
import { bulkDeleteSummary, providerFailureNotice, realDebridAccountSummary, streamBlocks, torBoxAccountSummary } from '@/bot/views/library.ts';
import { LISTING_PAGE_SIZE } from '@/config/constants.ts';
import { parseRef } from '@/providers/model.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';

/** A pasted text can be as long as a whole message; echoing it in full would not fit the reply. */
const MAX_ECHOED_QUERY_LENGTH = 100;

/** Commands that read and maintain what is already in the configured provider accounts. */
export function libraryHandlers(dependencies: BotDependencies): Composer<Context> {
	const { realDebrid, torbox, library, sleep } = dependencies;
	const composer = new Composer<Context>();
	composer.use(listingNavigation(dependencies));
	composer.use(cleanByHandlers(dependencies));

	composer.command('conta', async (ctx) => {
		const [rdResult, tbResult] = await Promise.allSettled([
			realDebrid ? Promise.all([realDebrid.getUser(), realDebrid.getActiveTorrentCount()]) : Promise.resolve(undefined),
			torbox ? Promise.all([torbox.account(), torbox.list({ active: true }), torbox.list({ queued: true })]) : Promise.resolve(undefined),
		]);

		const blocks: string[] = [];
		if (rdResult.status === 'fulfilled' && rdResult.value) blocks.push(realDebridAccountSummary(...rdResult.value));
		if (tbResult.status === 'fulfilled' && tbResult.value) {
			const [account, active, queued] = tbResult.value;
			blocks.push(torBoxAccountSummary(account, active.length, queued.length));
		}
		const failures = [
			...(rdResult.status === 'rejected' ? [{ provider: 'rd' as const, error: rdResult.reason }] : []),
			...(tbResult.status === 'rejected' ? [{ provider: 'tb' as const, error: tbResult.reason }] : []),
		];
		if (failures.length > 0) {
			for (const failure of failures) console.warn(`[BOT] /conta failed for ${failure.provider}:`, failure.error);
			blocks.push(providerFailureNotice(failures));
		}
		if (blocks.length === 0) throw new UserFacingError('Não foi possível consultar a conta.');
		await replyBlocks(ctx, blocks, sleep);
	});

	composer.command('status_torrent', (ctx) => replyListing(ctx, dependencies, 't'));
	composer.command('status_download', (ctx) => {
		requireRealDebrid(dependencies, '/status_download');
		return replyListing(ctx, dependencies, 'd');
	});
	composer.command('incomplete', (ctx) => replyListing(ctx, dependencies, 'i'));

	composer.command('download', async (ctx) => {
		const ref = parseRef(requireArgument(ctx, '/download 12345'), dependencies.providers);
		if (ref.provider === 'tb') return await replyTorBoxDownload(ctx, dependencies, ref);
		const links = await library.getDownloadLinks(ref.id);
		await replyDownloadLinks(ctx, '📥 Links de download', links, sleep);
	});

	composer.command('unrestrict', async (ctx) => {
		const client = requireRealDebrid(dependencies, '/unrestrict');
		const file = await client.unrestrictLink(requireArgument(ctx, '/unrestrict https://hoster.com/arquivo'));
		await replyDownloadLinks(ctx, '🔓 Link liberado', [file], sleep);
	});

	composer.command('stream', async (ctx) => {
		const client = requireRealDebrid(dependencies, '/stream');
		const blocks = streamBlocks(await client.getTranscodeLinks(requireArgument(ctx, '/stream 12345')));
		if (blocks.length === 0) return void (await ctx.reply('❌ Nenhum link de streaming disponível para este arquivo.'));
		await replyBlocks(ctx, [bold('🎥 Links de streaming'), ...blocks], sleep);
	});

	composer.command('delete_torrent', async (ctx) => {
		const ref = parseRef(requireArgument(ctx, '/delete_torrent 12345'), dependencies.providers);
		if (ref.provider === 'tb') {
			await library.deleteTorBoxTorrent(ref);
			return void (await ctx.reply(
				ref.queued ? `✅ Item tbq:${ref.id} removido da fila do TorBox.` : `✅ Torrent tb:${ref.id} deletado do TorBox (pacote inteiro).`,
			));
		}
		await library.deleteRealDebridTorrent(ref.id);
		await ctx.reply(`✅ Torrent ${ref.id} deletado.`);
	});

	composer.command('delete_download', async (ctx) => {
		const client = requireRealDebrid(dependencies, '/delete_download');
		const id = requireArgument(ctx, '/delete_download 12345');
		await client.deleteDownload(id);
		await ctx.reply(`✅ Download ${id} deletado.`);
	});

	composer.command('clean_by', async (ctx) => {
		const query = requireArgument(ctx, '/clean_by zelda');
		await startCleanBy(ctx, query, dependencies);
	});

	composer.command('clean_nsw', async (ctx) => {
		requireRealDebrid(dependencies, '/clean_nsw');
		await ctx.reply('🧹 Verificando os arquivos de cada torrent, isso pode levar alguns minutos…');
		const result = await library.deleteSwitchTorrents();
		await replyBlocks(ctx, [bulkDeleteSummary(result, 'de jogos de Nintendo Switch', describeError)], sleep);
	});

	return composer;
}

/**
 * Search torrents and downloads by name across all configured providers and reply with the matches:
 * literal matches as listings the user can page through, AI suggestions as groups of cards.
 * @param ctx - Context of the message carrying the query
 * @param query - Text typed by the user
 */
export async function replySearch(ctx: Context, query: string, dependencies: BotDependencies): Promise<void> {
	const { torrents, downloads, suggested, failures } = await dependencies.library.search(query);
	const multiple = dependencies.providers.length > 1;

	if (torrents.length === 0 && downloads.length === 0) {
		if (failures.length > 0) {
			return void (await replyHtml(
				ctx,
				`❌ Nenhum resultado disponível para "${escapeHtml(truncate(query, MAX_ECHOED_QUERY_LENGTH))}".\n\n${providerFailureNotice(failures)}`,
			));
		}
		return void (await replyHtml(ctx, `❌ Nenhum resultado para "${escapeHtml(truncate(query, MAX_ECHOED_QUERY_LENGTH))}".`));
	}

	if (suggested) {
		await replyHtml(ctx, `🤖 Nenhum nome contém "${escapeHtml(truncate(query, MAX_ECHOED_QUERY_LENGTH))}". Estas são sugestões da IA:`);
		const groups = [
			{ title: '📥 Torrents sugeridos', entries: torrents.map(torrentEntry), showProviders: multiple },
			{ title: '📦 Downloads sugeridos', entries: downloads.map(downloadEntry), showProviders: false },
		];
		for (const { title, entries, showProviders } of groups) {
			for (let offset = 0; offset < entries.length; offset += LISTING_PAGE_SIZE) {
				await dependencies.sleep(DELAY_BETWEEN_MESSAGES_MS);
				await replyEntries(ctx, title, entries.slice(offset, offset + LISTING_PAGE_SIZE), showProviders);
			}
		}
		return;
	}

	if (failures.length > 0) await replyHtml(ctx, providerFailureNotice(failures));
	if (torrents.length > 0) {
		await replyListing(ctx, dependencies, 'st', query, {
			items: torrents.slice(0, LISTING_PAGE_SIZE).map(torrentEntry),
			total: torrents.length,
		});
	}
	if (downloads.length > 0) {
		await replyListing(ctx, dependencies, 'sd', query, {
			items: downloads.slice(0, LISTING_PAGE_SIZE).map(downloadEntry),
			total: downloads.length,
		});
	}
}
