import { Composer, type Context, InlineKeyboard } from 'grammy';
import type { Message } from 'grammy/types';
import type { BotDependencies } from '@/bot/createBot.ts';
import { answerSilently, describeError, replyBlocks, replyHtml } from '@/bot/messaging.ts';
import { claimPrompt, consumePrompt, freshPromptMessage, hasActiveButton, repliedOrigin, updatePrompt } from '@/bot/prompts.ts';
import { escapeHtml, truncate } from '@/bot/views/html.ts';
import { bulkDeletePreview, bulkDeleteSummary, providerFailureNotice } from '@/bot/views/library.ts';
import { TELEGRAM_MESSAGE_LIMIT } from '@/config/constants.ts';
import { PROVIDER_LABELS, type ProviderId } from '@/providers/model.ts';
import type { BulkPreview } from '@/services/LibraryService.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';

const MAX_ECHOED_QUERY_LENGTH = 100;
/** Leave headroom inside the 15-minute queue wall clock for the final summary message. */
const CONFIRM_BUDGET_MS = 12 * 60 * 1000;
const ACCOUNT_CHOICE_PATTERN = /^cby:(rd|tb|both)$/;
const CONFIRM_PATTERN = /^cby:ok:(rd|tb|both):([0-9a-f]{14})$/;
const CANCEL = 'cby:no';

type CleanScope = ProviderId | 'both';

function subjectOf(query: string): string {
	return `com "${truncate(query, MAX_ECHOED_QUERY_LENGTH)}" no nome`;
}

function providersOf(scope: CleanScope, dependencies: BotDependencies): readonly ProviderId[] {
	if (scope === 'both') return dependencies.providers;
	if (!dependencies.providers.includes(scope)) throw new UserFacingError(`O provedor ${PROVIDER_LABELS[scope]} não está configurado neste bot.`);
	return [scope];
}

function previewKeyboard(scope: CleanScope, preview: BulkPreview): InlineKeyboard {
	return new InlineKeyboard().text(`✅ Sim, deletar (${preview.items.length})`, `cby:ok:${scope}:${preview.signature}`).row().text('❌ Cancelar', CANCEL);
}

function previewText(preview: BulkPreview, query: string, prefix?: string): string {
	if (preview.items.length === 0 && preview.failures.length === 0) {
		return `❌ Nenhum torrent encontrado ${escapeHtml(subjectOf(query))}. Nada foi excluído.`;
	}
	const notice = providerFailureNotice(preview.failures);
	const suffix = notice ? `\n\n${notice}` : '';
	return (
		bulkDeletePreview(preview, subjectOf(query), {
			prefix,
			maxLength: TELEGRAM_MESSAGE_LIMIT - suffix.length,
		}) + suffix
	);
}

function readOriginalQuery(origin: Message): string {
	const match = origin.text?.match(/^\/clean_by(?:@\w+)?\s+([\s\S]+)$/);
	if (!match) throw new UserFacingError('Não encontrei o comando /clean_by original. Envie /clean_by novamente.');
	return match[1].trim();
}

/**
 * Send the next step of `/clean_by` as a NEW reply to the original command.
 * A claimed prompt message never receives buttons again, so a delayed duplicate tap carrying its old
 * keyboard snapshot can never trigger a newly-rendered confirmation or retry button.
 */
async function sendNextStep(ctx: Context, origin: Message, html: string, keyboard?: InlineKeyboard): Promise<void> {
	await ctx.reply(html, {
		parse_mode: 'HTML',
		link_preview_options: { is_disabled: true },
		reply_parameters: { message_id: origin.message_id },
		reply_markup: keyboard,
	});
}

async function sendPreview(ctx: Context, origin: Message, preview: BulkPreview, query: string, scope: CleanScope, prefix?: string): Promise<void> {
	const hasTargets = preview.items.length > 0 && preview.failures.length === 0;
	await sendNextStep(ctx, origin, previewText(preview, query, prefix), hasTargets ? previewKeyboard(scope, preview) : undefined);
}

/** Start `/clean_by`: immediate for RD-only installs; interactive account choice + preview otherwise. */
export async function startCleanBy(ctx: Context, query: string, dependencies: BotDependencies): Promise<void> {
	const { library, providers, sleep } = dependencies;
	if (providers.length === 1 && providers[0] === 'rd') {
		const result = await library.deleteTorrentsByName(query);
		return void (await replyBlocks(ctx, [bulkDeleteSummary(result, subjectOf(query), describeError)], sleep));
	}

	const messageId = ctx.message?.message_id;
	if (providers.length > 1) {
		const keyboard = new InlineKeyboard()
			.text('📥 Real-Debrid', 'cby:rd')
			.text('🌐 TorBox', 'cby:tb')
			.row()
			.text('🔀 Ambos', 'cby:both')
			.text('❌ Cancelar', CANCEL);
		await replyHtml(
			ctx,
			`🧹 Remover torrents ${escapeHtml(subjectOf(query))}. Em qual conta?\n\nA escolha e a confirmação valem por 15 minutos.`,
			keyboard,
			messageId,
		);
		return;
	}

	const scope: CleanScope = providers[0];
	const preview = await library.previewBulkDelete(query, [scope]);
	const hasTargets = preview.items.length > 0 && preview.failures.length === 0;
	await ctx.reply(previewText(preview, query), {
		parse_mode: 'HTML',
		link_preview_options: { is_disabled: true },
		reply_parameters: messageId ? { message_id: messageId } : undefined,
		reply_markup: hasTargets ? previewKeyboard(scope, preview) : undefined,
	});
}

/** Interactive `/clean_by` buttons: account selection, confirmation, drift detection and cancellation. */
export function cleanByHandlers(dependencies: BotDependencies): Composer<Context> {
	const composer = new Composer<Context>();

	composer.callbackQuery(ACCOUNT_CHOICE_PATTERN, async (ctx) => {
		const match = ACCOUNT_CHOICE_PATTERN.exec(ctx.callbackQuery.data);
		if (!match) throw new Error(`Invalid callback data: ${ctx.callbackQuery.data}`);
		const scope = match[1] as CleanScope;
		const prompt = freshPromptMessage(ctx, dependencies.now);
		if (!hasActiveButton(prompt, ctx.callbackQuery.data)) return await answerSilently(ctx);
		const origin = repliedOrigin(prompt);
		const query = readOriginalQuery(origin);
		if (!(await claimPrompt(ctx))) return await answerSilently(ctx);
		await updatePrompt(ctx, `🧹 Conta selecionada: ${scope === 'both' ? 'Ambas' : PROVIDER_LABELS[scope]}. Veja a prévia abaixo.`);
		await answerSilently(ctx);

		const preview = await dependencies.library.previewBulkDelete(query, providersOf(scope, dependencies));
		await sendPreview(ctx, origin, preview, query, scope);
	});

	composer.callbackQuery(CONFIRM_PATTERN, async (ctx) => {
		const match = CONFIRM_PATTERN.exec(ctx.callbackQuery.data);
		if (!match) throw new Error(`Invalid callback data: ${ctx.callbackQuery.data}`);
		const scope = match[1] as CleanScope;
		const expectedSignature = match[2];
		const deadline = dependencies.now() + CONFIRM_BUDGET_MS;
		const prompt = freshPromptMessage(ctx, dependencies.now);
		if (!hasActiveButton(prompt, ctx.callbackQuery.data)) return await answerSilently(ctx);
		const origin = repliedOrigin(prompt);
		const query = readOriginalQuery(origin);
		const providers = providersOf(scope, dependencies);

		if (!(await claimPrompt(ctx))) {
			return await answerSilently(ctx, 'Esta confirmação já foi processada.');
		}
		await updatePrompt(ctx, '🧹 Revalidando a lista de torrents…');
		await answerSilently(ctx);

		const fresh = await dependencies.library.previewBulkDelete(query, providers);
		if (fresh.failures.length > 0) {
			await updatePrompt(ctx, '⚠️ Não foi possível revalidar a lista. Nenhum torrent foi excluído; veja abaixo para tentar novamente.');
			const retryKeyboard = new InlineKeyboard().text('🔄 Tentar novamente', `cby:ok:${scope}:${expectedSignature}`).text('❌ Cancelar', CANCEL);
			const html = [
				'⚠️ <b>Não foi possível revalidar a lista agora.</b> Nenhum torrent foi excluído.',
				providerFailureNotice(fresh.failures),
				'Tente novamente dentro do prazo de 15 minutos ou cancele.',
			].join('\n\n');
			await sendNextStep(ctx, origin, html, retryKeyboard);
			return;
		}

		if (fresh.signature !== expectedSignature) {
			await updatePrompt(ctx, '⚠️ A lista de torrents mudou desde esta prévia. Nada foi excluído; revise a nova prévia abaixo.');
			await sendPreview(
				ctx,
				origin,
				fresh,
				query,
				scope,
				'⚠️ <b>A lista de torrents mudou desde a prévia anterior.</b> Nada foi excluído ainda. Revise a nova lista e confirme novamente:',
			);
			return await answerSilently(ctx, '⚠️ A lista mudou desde a prévia. Confirme novamente.', true);
		}

		if (fresh.items.length === 0) {
			await updatePrompt(ctx, `❌ Nenhum torrent encontrado ${escapeHtml(subjectOf(query))}. Nada foi excluído.`);
			return;
		}

		await updatePrompt(ctx, `🧹 Excluindo ${fresh.items.length} torrent(s)…`);
		const result = await dependencies.library.executeBulkDelete(fresh, { deadline });
		await replyBlocks(ctx, [bulkDeleteSummary(result, subjectOf(query), describeError, dependencies.providers.length > 1)], dependencies.sleep);
	});

	composer.callbackQuery(CANCEL, async (ctx) => {
		await consumePrompt(ctx, '❌ Limpeza cancelada. Nenhum torrent foi excluído.');
		await answerSilently(ctx);
	});

	return composer;
}
