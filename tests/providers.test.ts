import { assert, test } from 'vitest';
import { ConfigurationError, loadConfig } from '@/config/environment.ts';
import { formatRef, parseCallbackRef, parseRef } from '@/providers/model.ts';
import { UserFacingError } from '@/util/UserFacingError.ts';
import { startBot } from './support/botHarness.ts';
import { rejects } from './support/rejects.ts';

const BASE_ENV = { BOT_TOKEN: 'b', ALLOWED_USER_ID: '42' };

test('accepts Real-Debrid only, TorBox only, or both providers', () => {
	assert.deepStrictEqual(loadConfig({ ...BASE_ENV, RD_TOKEN: 'rd' }), {
		botToken: 'b',
		realDebridToken: 'rd',
		torboxToken: undefined,
		allowedUserId: 42,
		webhookUrl: 'https://real-debrid-cache-bot.lucasliet.workers.dev/webhook',
		tinfoil: { updateUrl: 'https://foil.lucasliet.com.br/update', credentials: undefined },
		aiSearch: { model: '@cf/cloudflare/clef', minProbability: 0.5 },
	});
	assert.strictEqual(loadConfig({ ...BASE_ENV, TORBOX_API_KEY: ' tb ' }).torboxToken, 'tb');
	const both = loadConfig({ ...BASE_ENV, RD_TOKEN: 'rd', TORBOX_API_KEY: 'tb' });
	assert.strictEqual(both.realDebridToken, 'rd');
	assert.strictEqual(both.torboxToken, 'tb');
});

test('refuses to start when neither provider token is configured', () => {
	assert.throws(() => loadConfig(BASE_ENV), ConfigurationError, 'RD_TOKEN, TORBOX_API_KEY');
	assert.throws(() => loadConfig({ ...BASE_ENV, RD_TOKEN: '  ' }), ConfigurationError);
});

test('routes plain ids to the single provider or to Real-Debrid when both exist', () => {
	assert.deepStrictEqual(parseRef('123', ['rd']), { provider: 'rd', id: '123' });
	assert.deepStrictEqual(parseRef('123', ['tb']), { provider: 'tb', id: '123' });
	assert.deepStrictEqual(parseRef('ABC', ['rd', 'tb']), { provider: 'rd', id: 'ABC' });
	assert.deepStrictEqual(parseRef('tb:123', ['rd', 'tb']), { provider: 'tb', id: '123' });
	assert.deepStrictEqual(parseRef('rd:ABC', ['rd', 'tb']), { provider: 'rd', id: 'ABC' });
});

test('rejects ids pointing to a disabled provider or malformed prefixes', async () => {
	await rejects(() => Promise.resolve(parseRef('tb:123', ['rd'])), UserFacingError, 'TorBox não está configurado');
	await rejects(() => Promise.resolve(parseRef('rd:ABC', ['tb'])), UserFacingError, 'Real-Debrid não está configurado');
	assert.throws(() => parseRef('other:1', ['rd', 'tb']), UserFacingError);
	assert.throws(() => parseRef('tb:', ['tb']), UserFacingError);
});

test('always qualifies TorBox buttons (including queue namespace) and prefixes RD only when both exist', () => {
	assert.strictEqual(formatRef({ provider: 'rd', id: 'A' }, false), 'A');
	assert.strictEqual(formatRef({ provider: 'tb', id: '1' }, false), 'tb:1');
	assert.strictEqual(formatRef({ provider: 'tb', id: '1' }, true), 'tb:1');
	assert.strictEqual(formatRef({ provider: 'tb', id: '1', queued: true }, false), 'tbq:1');
	assert.strictEqual(formatRef({ provider: 'tb', id: '1', queued: true }, true), 'tbq:1');
	assert.strictEqual(formatRef({ provider: 'rd', id: 'A' }, true), 'rd:A');
});

test('TorBox buttons stay qualified on single-provider installs, so adding RD later cannot reroute them', async () => {
	const bot = await startBot({ config: { realDebridToken: undefined, torboxToken: 'tb-key' } });
	bot.torbox.seedTorrent({ id: 1, name: 'Only TB' });
	await bot.sendText('/status_torrent');

	const removeData = bot.buttons()[0].split('=')[1];
	assert.strictEqual(removeData, 'x:rm:t:1:tb:1');

	const dual = await startBot({ config: { torboxToken: 'tb-key' } });
	dual.realDebrid.seedTorrent({ id: '1', filename: 'RD numeric 1' });
	dual.torbox.seedTorrent({ id: 1, name: 'Only TB' });
	await dual.pressButton(removeData);
	await dual.pressButton('x:ry:t:1:tb:1');

	assert.strictEqual(dual.realDebrid.torrents.has('1'), true, 'RD torrent with colliding numeric id must survive');
	assert.strictEqual(dual.torbox.torrents.has(1), false);
});

test('unprefixed callback ids always resolve to legacy Real-Debrid and are refused on TorBox-only installs', async () => {
	assert.deepStrictEqual(parseCallbackRef('7', ['rd', 'tb']), { provider: 'rd', id: '7' });
	assert.throws(() => parseCallbackRef('7', ['tb']), UserFacingError, 'configuração anterior com Real-Debrid');

	const rdOnly = await startBot();
	rdOnly.realDebrid.seedTorrent({ id: '7', filename: 'RD 7' });
	await rdOnly.pressButton('x:rm:t:1:7');
	assert.deepStrictEqual(rdOnly.buttons()[0], '✅ Sim, deletar=x:ry:t:1:7');

	const tbOnly = await startBot({ config: { realDebridToken: undefined, torboxToken: 'tb-key' } });
	tbOnly.torbox.seedTorrent({ id: 7, name: 'TB 7' });
	await tbOnly.pressButton('x:ry:t:1:7');

	assert.strictEqual(tbOnly.torbox.torrents.has(7), true);
	assert.strictEqual(tbOnly.torbox.requestsTo('POST', '/torrents/controltorrent').length, 0);
	assert.include(tbOnly.texts().at(-1) ?? '', 'configuração anterior com Real-Debrid');
});
