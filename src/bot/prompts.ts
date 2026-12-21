import type { Context } from 'grammy';
import type { Message } from 'grammy/types';
import { UserFacingError } from '@/util/UserFacingError.ts';

/** How long a destination choice or bulk-delete preview stays valid without persistent storage. */
export const PROMPT_TTL_MS = 15 * 60 * 1000;

/**
 * Validate that a prompt button was tapped within 15 minutes of the prompt message being sent.
 * Editing a Telegram message preserves its original `date`, so multi-step flows keep the original deadline.
 */
export function freshPromptMessage(ctx: Context, now: () => number): Message {
	const message = ctx.callbackQuery?.message;
	const originDate = message && 'reply_to_message' in message ? message.reply_to_message?.date : undefined;
	const sentAt = originDate && originDate > 0 ? originDate : message && 'date' in message ? message.date : 0;
	if (!message || !sentAt || now() - sentAt * 1000 > PROMPT_TTL_MS) {
		throw new UserFacingError('Esta escolha expirou (limite de 15 minutos). Envie o pedido novamente.');
	}
	return message;
}

/** Recover the user message a bot prompt replied to, verifying it belongs to the same chat. */
export function repliedOrigin(message: Message): Message {
	const origin = message.reply_to_message;
	if (!origin || origin.chat.id !== message.chat.id) {
		throw new UserFacingError('Não encontrei a mensagem original deste pedido. Envie novamente.');
	}
	return origin;
}

/**
 * Whether the tapped button is still attached to the prompt message. Consuming a prompt clears its
 * inline keyboard, so a delayed or repeated tap on an already-handled prompt is ignored.
 */
export function hasActiveButton(message: Message, data: string): boolean {
	return Boolean(message.reply_markup?.inline_keyboard.some((row) => row.some((button) => 'callback_data' in button && button.callback_data === data)));
}

/**
 * Atomically claim a prompt by removing its inline keyboard BEFORE any side effect.
 * Removing buttons from an already-buttonless message makes Telegram answer "message is not modified",
 * even when two taps were queued carrying the original keyboard snapshot.
 * @returns `false` when the prompt was already claimed by a previous tap (idempotency guard)
 */
export async function claimPrompt(ctx: Context): Promise<boolean> {
	try {
		await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: [] } });
		return true;
	} catch (error) {
		if (error instanceof Error && error.message.includes('message is not modified')) return false;
		throw error;
	}
}

/**
 * Update the text of an already-claimed prompt (progress or outcome).
 * Cosmetic edits must never abort the provider work they report on, so failures are logged and swallowed.
 */
export async function updatePrompt(ctx: Context, html: string): Promise<void> {
	try {
		await ctx.editMessageText(html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
	} catch (error) {
		console.warn('[BOT] Could not update prompt message:', error);
	}
}

/** Claim a one-shot prompt and replace its text; returns `false` when a previous tap already claimed it. */
export async function consumePrompt(ctx: Context, html: string): Promise<boolean> {
	if (!(await claimPrompt(ctx))) return false;
	await updatePrompt(ctx, html);
	return true;
}
