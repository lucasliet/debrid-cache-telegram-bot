import { autoRetry } from '@grammyjs/auto-retry';
import { Bot, type Context } from 'grammy';
import type { BotFullInfo } from 'grammy/types';
import { type DecisionModelRunner, LibrarySearchAssistant } from '@/ai/LibrarySearchAssistant.ts';
import { helpMessage, welcomeMessage } from '@/bot/commands.ts';
import { ingestionHandlers } from '@/bot/handlers/ingestion.ts';
import { destinationHandlers } from '@/bot/handlers/ingestionDestination.ts';
import { libraryHandlers } from '@/bot/handlers/library.ts';
import { replyHtml } from '@/bot/messaging.ts';
import { allowOnly, errorBoundary, requireRealDebrid } from '@/bot/middleware.ts';
import type { AppConfig } from '@/config/environment.ts';
import type { ProviderId } from '@/providers/model.ts';
import { RealDebridClient } from '@/realdebrid/RealDebridClient.ts';
import { LibraryService } from '@/services/LibraryService.ts';
import { TinfoilService } from '@/services/TinfoilService.ts';
import { TorBoxIngestionService } from '@/services/TorBoxIngestionService.ts';
import { TorrentIngestionService } from '@/services/TorrentIngestionService.ts';
import { TorBoxClient } from '@/torbox/TorBoxClient.ts';
import { sleep as realSleep, type Sleep } from '@/util/sleep.ts';

/** Everything the handlers depend on, wired once in `buildDependencies` and replaceable in tests. */
export interface BotDependencies {
	readonly config: AppConfig;
	/** Providers enabled by the presence of their API keys, in display order. */
	readonly providers: readonly ProviderId[];
	readonly realDebrid?: RealDebridClient;
	readonly torbox?: TorBoxClient;
	readonly library: LibraryService;
	/** Real-Debrid per-file/bundle ingestion strategy (undefined on TorBox-only installs). */
	readonly ingestion?: TorrentIngestionService;
	/** TorBox single-package ingestion strategy (undefined on Real-Debrid-only installs). */
	readonly torboxIngestion?: TorBoxIngestionService;
	readonly tinfoil: TinfoilService;
	readonly fetch: typeof fetch;
	readonly sleep: Sleep;
	readonly now: () => number;
}

export interface BotOptions {
	/** Outbound HTTP used for provider APIs, Tinfoil and Telegram file downloads. */
	fetch?: typeof fetch;
	sleep?: Sleep;
	now?: () => number;
	/** Workers AI binding; without it (e.g. running locally) search has no AI fallback. */
	ai?: DecisionModelRunner;
	/** Bot identity; when given, the `getMe` call to Telegram is skipped. */
	botInfo?: BotFullInfo;
}

/** Composition root: build the object graph from the configuration, instantiating only enabled providers. */
export function buildDependencies(config: AppConfig, options: BotOptions = {}): BotDependencies {
	const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
	const sleep = options.sleep ?? realSleep;
	const now = options.now ?? Date.now;
	const realDebrid = config.realDebridToken ? new RealDebridClient({ token: config.realDebridToken, fetch: fetchImpl, sleep, now }) : undefined;
	const torbox = config.torboxToken ? new TorBoxClient({ token: config.torboxToken, fetch: fetchImpl, sleep, now }) : undefined;
	const assistant = options.ai ? new LibrarySearchAssistant(options.ai, config.aiSearch) : undefined;

	return {
		config,
		providers: [...(realDebrid ? (['rd'] as const) : []), ...(torbox ? (['tb'] as const) : [])],
		realDebrid,
		torbox,
		library: new LibraryService({ realDebrid, torbox }, { assistant, now }),
		ingestion: realDebrid ? new TorrentIngestionService(realDebrid, { sleep, now }) : undefined,
		torboxIngestion: torbox ? new TorBoxIngestionService(torbox) : undefined,
		tinfoil: new TinfoilService({ ...config.tinfoil, fetch: fetchImpl }),
		fetch: fetchImpl,
		sleep,
		now,
	};
}

/**
 * Create the bot with every handler registered. Handlers are awaited end to end, so an update
 * is only considered handled (and its queue message acknowledged) after the work finishes.
 * @param config - Application configuration
 * @param options - Overrides for outbound I/O and bot identity
 * @returns Initialized bot
 */
export async function createBot(config: AppConfig, options: BotOptions = {}): Promise<Bot<Context>> {
	const dependencies = buildDependencies(config, options);
	const bot = new Bot<Context>(config.botToken, { botInfo: options.botInfo });
	// Honour Telegram's flood control (429 retry_after) instead of losing the message. Network errors are not
	// retried: the plugin would retry them without bound, stalling the work a progress edit only reports on.
	bot.api.config.use(autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 30, rethrowHttpErrors: true }));
	if (!options.botInfo) await bot.init();

	bot.use(errorBoundary, allowOnly(config.allowedUserId));

	bot.command('start', (ctx) => replyHtml(ctx, welcomeMessage(dependencies.providers)));
	bot.command(['ajuda', 'help'], (ctx) => replyHtml(ctx, helpMessage(dependencies.providers)));
	bot.command('update_tinfoil', async (ctx) => {
		requireRealDebrid(dependencies, '/update_tinfoil');
		await dependencies.tinfoil.refresh();
		await ctx.reply('✅ Atualização do Tinfoil concluída com sucesso!');
	});

	bot.use(destinationHandlers(dependencies));
	bot.use(libraryHandlers(dependencies));
	bot.use(ingestionHandlers(dependencies));

	return bot;
}
