import { type Api, Composer, type Context } from 'grammy';
import type { Message } from 'grammy/types';
import type { BotDependencies } from '@/bot/createBot.ts';
import { runRealDebridIngestion, runTorBoxIngestion } from '@/bot/handlers/ingestion.ts';
import { answerSilently, describeError, replyHtml } from '@/bot/messaging.ts';
import { claimPrompt, consumePrompt, freshPromptMessage, hasActiveButton, repliedOrigin, updatePrompt } from '@/bot/prompts.ts';
import { escapeHtml } from '@/bot/views/html.ts';
import { MAGNET_PATTERN, type TorrentSource } from '@/services/TorrentIngestionService.ts';
import { downloadTelegramFile } from '@/telegram/files.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';

const DESTINATION_PATTERN = /^dest:(rd|tb|both|no)$/;

async function resolveSource(api: Api, origin: Message, dependencies: BotDependencies): Promise<TorrentSource> {
	if (origin.from?.id !== dependencies.config.allowedUserId) {
		throw new UserFacingError('A mensagem original não pertence ao usuário autorizado.');
	}
	if (origin.document) {
		if (!origin.document.file_name?.toLowerCase().endsWith('.torrent')) {
			throw new UserFacingError('O documento original não é um arquivo .torrent.');
		}
		const bytes = await downloadTelegramFile(api, dependencies.config.botToken, origin.document, dependencies.fetch);
		return { kind: 'file', bytes };
	}
	const magnet = origin.text?.match(MAGNET_PATTERN)?.[0];
	if (magnet) return { kind: 'magnet', magnet };
	throw new UserFacingError('Não encontrei um link magnet ou arquivo .torrent na mensagem original.');
}

/** Reply to the user without letting a Telegram delivery failure reject an already-settled provider run. */
async function notify(ctx: Context, html: string): Promise<void> {
	try {
		await replyHtml(ctx, html);
	} catch (error) {
		console.error('[INGESTION] Could not deliver ingestion outcome to Telegram:', error);
	}
}

/** Handle destination choices for incoming torrents, running "Ambos" independently per provider. */
export function destinationHandlers(dependencies: BotDependencies): Composer<Context> {
	const composer = new Composer<Context>();

	composer.callbackQuery(DESTINATION_PATTERN, async (ctx) => {
		const match = DESTINATION_PATTERN.exec(ctx.callbackQuery.data);
		if (!match) throw new Error(`Invalid callback data: ${ctx.callbackQuery.data}`);
		const choice = match[1];

		if (choice === 'no') {
			await consumePrompt(ctx, '❌ Envio cancelado.');
			return await answerSilently(ctx);
		}

		const prompt = freshPromptMessage(ctx, dependencies.now);
		if (!hasActiveButton(prompt, ctx.callbackQuery.data)) {
			return await answerSilently(ctx, 'Este pedido já foi processado.');
		}
		const origin = repliedOrigin(prompt);
		const heading = choice === 'rd' ? '📥 Real-Debrid' : choice === 'tb' ? '🌐 TorBox' : '🔀 Real-Debrid + TorBox';
		if (!(await claimPrompt(ctx))) {
			return await answerSilently(ctx, 'Este pedido já foi processado.');
		}
		await updatePrompt(ctx, `📤 Enviando para ${heading}…`);
		await answerSilently(ctx);

		let source: TorrentSource;
		try {
			source = await resolveSource(ctx.api, origin, dependencies);
		} catch (error) {
			await updatePrompt(ctx, '❌ Não foi possível ler o torrent da mensagem original. Reenvie o arquivo ou magnet.');
			throw error;
		}

		if (choice === 'rd') {
			await runRealDebridIngestion(ctx, source, dependencies, { target: { chatId: prompt.chat.id, messageId: prompt.message_id } });
			return;
		}
		if (choice === 'tb') {
			try {
				await runTorBoxIngestion(ctx, source, dependencies);
				await updatePrompt(ctx, '🌐 TorBox: ✅ Processamento concluído.');
			} catch (error) {
				await updatePrompt(ctx, '🌐 TorBox: ❌ Não foi possível concluir a adição do torrent.');
				throw error;
			}
			return;
		}

		// "Ambos": each provider runs to completion independently; one failure never cancels, repeats or abandons the other.
		const realDebridRun = runRealDebridIngestion(ctx, source, dependencies, {
			target: { chatId: prompt.chat.id, messageId: prompt.message_id },
			heading: '📥 Real-Debrid',
		}).catch(async (error: unknown) => {
			console.warn('[INGESTION] Real-Debrid failed during dual-provider ingestion:', error);
			await notify(ctx, `📥 <b>Real-Debrid:</b> ❌ ${escapeHtml(describeError(error))}`);
		});

		const torboxRun = runTorBoxIngestion(ctx, source, dependencies)
			.then(() => notify(ctx, '🌐 <b>TorBox:</b> ✅ Processamento concluído.'))
			.catch(async (error: unknown) => {
				console.warn('[INGESTION] TorBox failed during dual-provider ingestion:', error);
				await notify(ctx, `🌐 <b>TorBox:</b> ❌ ${escapeHtml(describeError(error))}`);
			});

		await Promise.allSettled([realDebridRun, torboxRun]);
	});

	return composer;
}
