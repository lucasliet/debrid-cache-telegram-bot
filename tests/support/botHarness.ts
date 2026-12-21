import type { BotFullInfo, InlineKeyboardMarkup, Message, MessageEntity, Update } from 'grammy/types';
import type { DecisionModelRunner } from '@/ai/LibrarySearchAssistant.ts';
import { createBot } from '@/bot/createBot.ts';
import type { AppConfig } from '@/config/environment.ts';
import { FakeRealDebrid } from './fakeRealDebrid.ts';
import { FakeTorBox } from './fakeTorBox.ts';

export const OWNER_ID = 1000;

export const TEST_CONFIG: AppConfig = {
	botToken: '123:test-token',
	realDebridToken: 'rd-token',
	torboxToken: undefined,
	allowedUserId: OWNER_ID,
	webhookUrl: 'https://bot.example/webhook',
	tinfoil: { updateUrl: 'https://tinfoil.example/update', credentials: 'user:pass' },
	aiSearch: { model: '@cf/cloudflare/clef', minProbability: 0.5 },
};

export interface TelegramCall {
	method: string;
	payload: Record<string, unknown>;
}

export interface BotHarnessOptions {
	config?: Partial<AppConfig>;
	externalFetch?: typeof fetch;
	ai?: DecisionModelRunner;
	/** Controllable wall clock (ms), used both by the bot and by Telegram message timestamps. */
	now?: () => number;
}

/**
 * Run the real bot against in-memory Real-Debrid/TorBox APIs and a recorded Telegram API,
 * so tests exercise the whole path from an update (including reply chains) to the messages the user sees.
 */
export async function startBot(overrides: BotHarnessOptions = {}) {
	const realDebrid = new FakeRealDebrid();
	const torbox = new FakeTorBox();
	const telegramCalls: TelegramCall[] = [];
	const externalRequests: Request[] = [];
	const messages = new Map<number, Message>();
	const failTelegramMethods = new Set<string>();
	const now = overrides.now ?? (() => Date.now());
	let updateId = 0;
	let nextDocumentId = 0;
	let nextMessageId = 0;
	let lastSentMessageId = 0;

	const outboundFetch: typeof fetch = (input, init) => {
		const request = new Request(input, init);
		const hostname = new URL(request.url).hostname;
		if (hostname === 'api.real-debrid.com') return realDebrid.fetch(input, init);
		if (hostname === 'api.torbox.app') return torbox.fetch(input, init);
		externalRequests.push(request);
		return (overrides.externalFetch ?? (() => Promise.resolve(new Response('ok'))))(input, init);
	};

	const bot = await createBot(
		{ ...TEST_CONFIG, ...overrides.config },
		{
			fetch: outboundFetch,
			ai: overrides.ai,
			now,
			sleep: () => Promise.resolve(),
			botInfo: {
				id: 1,
				is_bot: true,
				first_name: 'Test',
				username: 'test_bot',
				can_join_groups: false,
				can_read_all_group_messages: false,
				supports_guest_queries: false,
				supports_inline_queries: false,
				needs_inline_query_location: false,
				can_connect_to_business: false,
				has_main_web_app: false,
				has_topics_enabled: false,
				allows_users_to_create_topics: false,
				has_topic_sidebar: false,
				can_manage_bots: false,
				supports_join_request_queries: false,
			} satisfies BotFullInfo,
		},
	);

	bot.api.config.use((_previous, method, payload) => {
		assertDeliverable(method, payload);
		if (failTelegramMethods.has(method)) {
			return Promise.resolve({ ok: false, error_code: 500, description: `Forced Telegram failure on ${method}` } as never);
		}
		if (method === 'editMessageReplyMarkup') {
			const targetId = (payload as { message_id?: number }).message_id ?? 0;
			const current = messages.get(targetId);
			const nextMarkup = (payload as { reply_markup?: InlineKeyboardMarkup }).reply_markup;
			const hadButtons = (current?.reply_markup?.inline_keyboard.flat().length ?? 0) > 0;
			const hasButtons = (nextMarkup?.inline_keyboard.flat().length ?? 0) > 0;
			if (current && hadButtons === hasButtons) {
				return Promise.resolve({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' } as never);
			}
		}
		telegramCalls.push({ method, payload });
		if (method === 'getFile') {
			return Promise.resolve({ ok: true, result: { file_id: 'F1', file_unique_id: 'U1', file_path: 'documents/file.torrent' } } as never);
		}
		if (method === 'editMessageReplyMarkup') {
			const targetId = (payload as { message_id?: number }).message_id ?? 0;
			const current = messages.get(targetId);
			if (current) current.reply_markup = (payload as { reply_markup?: InlineKeyboardMarkup }).reply_markup;
			return Promise.resolve({ ok: true, result: current ?? true } as never);
		}
		const replyToId = (payload as { reply_parameters?: { message_id?: number } }).reply_parameters?.message_id;
		const messageId = method === 'sendMessage' ? ++nextMessageId : ((payload as { message_id?: number }).message_id ?? 0);
		if (method === 'sendMessage') lastSentMessageId = messageId;
		const existing = method === 'editMessageText' ? messages.get(messageId) : undefined;
		const stored: Message = {
			...existing,
			message_id: messageId,
			date: existing?.date ?? Math.floor(now() / 1000),
			chat: { id: OWNER_ID, type: 'private', first_name: 'User' },
			from: { id: 1, is_bot: true, first_name: 'Test', username: 'test_bot' },
			text: 'text' in payload ? String(payload.text) : existing?.text,
			reply_markup: (payload as { reply_markup?: InlineKeyboardMarkup }).reply_markup,
			reply_to_message: replyToId === undefined ? existing?.reply_to_message : messages.get(replyToId),
		} as Message;
		messages.set(messageId, stored);
		const result = { message_id: messageId, date: stored.date, chat: stored.chat, text: stored.text, reply_to_message: stored.reply_to_message };
		return Promise.resolve({ ok: true, result } as never);
	});

	const message = (fields: Partial<Omit<Message, 'chat'>>, fromId = OWNER_ID): Update => {
		const incoming = {
			message_id: ++nextMessageId,
			date: Math.floor(now() / 1000),
			chat: { id: fromId, type: 'private' as const, first_name: 'User' },
			from: { id: fromId, is_bot: false, first_name: 'User' },
			...fields,
		};
		messages.set(incoming.message_id, incoming as Message);
		return { update_id: ++updateId, message: incoming };
	};

	const harness = {
		realDebrid,
		torbox,
		telegramCalls,
		externalRequests,
		messages,
		failTelegramMethods,
		/** Deliver a text message; a leading command (with its optional @botname) is tagged with the entity Telegram would attach. */
		sendText(text: string, fromId = OWNER_ID): Promise<void> {
			const command = text.match(/^\/\w+(@\w+)?/)?.[0];
			const entities: MessageEntity[] | undefined = command ? [{ type: 'bot_command', offset: 0, length: command.length }] : undefined;
			return bot.handleUpdate(message({ text, entities }, fromId));
		},
		/** Tap an inline button of the given message, as Telegram delivers it (including its `reply_to_message`). */
		pressButton(data: string, messageId = 1, fromId = OWNER_ID): Promise<void> {
			const target =
				messages.get(messageId) ??
				({ message_id: messageId, date: Math.floor(now() / 1000), chat: { id: OWNER_ID, type: 'private', first_name: 'User' }, text: 'listing' } as Message);
			return harness.pressButtonSnapshot(data, target, fromId);
		},
		/** Deliver a tap carrying an earlier snapshot of a message (e.g. two taps queued before the keyboard was removed). */
		pressButtonSnapshot(data: string, snapshot: Message, fromId = OWNER_ID): Promise<void> {
			return bot.handleUpdate({
				update_id: ++updateId,
				callback_query: {
					id: String(updateId),
					chat_instance: 'test',
					data,
					from: { id: fromId, is_bot: false, first_name: 'User' },
					message: structuredClone(snapshot),
				},
			});
		},
		/** Callback data of the navigation buttons attached to the last message sent or edited. */
		buttons(callIndex = -1): string[] {
			const sent = telegramCalls.filter((call) => call.method === 'sendMessage' || call.method === 'editMessageText');
			const last = callIndex < 0 ? sent.at(callIndex) : sent[callIndex];
			const markup = last?.payload.reply_markup as InlineKeyboardMarkup | undefined;
			const buttons = (markup?.inline_keyboard ?? []).flat();
			return buttons.map((button) => {
				const callbackData = 'callback_data' in button ? button.callback_data : undefined;
				const url = 'url' in button ? button.url : undefined;
				if (callbackData && new TextEncoder().encode(callbackData).length > 64) throw new Error(`callback data too long: ${callbackData}`);
				return `${button.text}=${callbackData ?? url}`;
			});
		},
		sendDocument(fileName: string, fileSize = 1024): Promise<void> {
			const fileId = `F${++nextDocumentId}`;
			return bot.handleUpdate(message({ document: { file_id: fileId, file_unique_id: `U${fileId}`, file_name: fileName, file_size: fileSize } }));
		},
		/** Texts of every message sent or edited, in order. */
		texts(): string[] {
			return telegramCalls.filter((call) => call.method === 'sendMessage' || call.method === 'editMessageText').map((call) => String(call.payload.text));
		},
		/** Message id of the most recently sent message. */
		lastMessageId(): number {
			return lastSentMessageId;
		},
	};

	return harness;
}

/**
 * Refuse what the real Bot API refuses, so tests cannot pass with undeliverable messages:
 * text over 4096 characters, and HTML with unknown or unbalanced tags or bare `<` / `&`.
 */
function assertDeliverable(method: string, payload: Record<string, unknown>): void {
	if (method !== 'sendMessage' && method !== 'editMessageText' && method !== 'editMessageReplyMarkup') return;
	const markup = (payload as { reply_markup?: InlineKeyboardMarkup }).reply_markup;
	for (const row of markup?.inline_keyboard ?? []) {
		for (const button of row) {
			if ('callback_data' in button && new TextEncoder().encode(button.callback_data).length > 64) {
				throw new Error(`Bad Request: callback_data exceeds 64 bytes (${button.callback_data})`);
			}
		}
	}
	if (method === 'editMessageReplyMarkup') return;
	const text = String(payload.text);
	if (text.length === 0) throw new Error('Bad Request: message text is empty');
	if (text.length > 4096) throw new Error(`Bad Request: message is too long (${text.length})`);
	if (payload.parse_mode !== 'HTML') return;

	const open: string[] = [];
	for (const [, closing, tag] of text.matchAll(/<(\/?)([a-z]+)(?: href="[^"<>]*")?>/g)) {
		if (!['b', 'code', 'a'].includes(tag)) throw new Error(`Bad Request: can't parse entities: unsupported tag <${tag}>`);
		if (!closing) open.push(tag);
		else if (open.pop() !== tag) throw new Error(`Bad Request: can't parse entities: unexpected </${tag}>`);
	}
	if (open.length > 0) throw new Error(`Bad Request: can't parse entities: unclosed <${open[0]}>`);
	const entities = text.match(/<(b|code|a)[ >]/g)?.length ?? 0;
	if (entities > 100) throw new Error(`Message carries ${entities} entities; Telegram keeps only the first 100`);

	const withoutMarkup = text.replace(/<\/?[a-z]+(?: href="[^"<>]*")?>/g, '').replace(/&(amp|lt|gt|quot);/g, '');
	if (/[<&]/.test(withoutMarkup)) throw new Error("Bad Request: can't parse entities: unescaped character");
}
