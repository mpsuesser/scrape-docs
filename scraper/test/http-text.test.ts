import { assert, describe, it } from '@effect/vitest';

import { ConfigProvider, Effect, Fiber, Layer } from 'effect';
import * as Option from 'effect/Option';
import { TestClock } from 'effect/testing';
import {
	Headers,
	HttpClient,
	HttpClientResponse
} from 'effect/unstable/http';

import { HttpText, HttpTextLayer } from '../http-text.ts';

const testToken = 'test-token';

const HttpClientTest = Layer.succeed(
	HttpClient.HttpClient,
	HttpClient.make((request) => {
		const authentication = Option.match(
			Headers.get(request.headers, 'authorization'),
			{
				onNone: () => 'anonymous',
				onSome: (header) =>
					header === `Bearer ${testToken}`
						? 'authenticated'
						: 'unexpected'
			}
		);
		return Effect.succeed(
			HttpClientResponse.fromWeb(request, new Response(authentication))
		);
	})
);

const GithubTokenTest = ConfigProvider.layer(
	ConfigProvider.fromUnknown({ GITHUB_TOKEN: testToken })
);

const fetchWith = (respond: () => Response) =>
	HttpText.use((http) => http.get('https://example.com/docs')).pipe(
		Effect.provide(HttpTextLayer),
		Effect.provideService(
			HttpClient.HttpClient,
			HttpClient.make((request) =>
				Effect.sync(() => HttpClientResponse.fromWeb(request, respond()))
			)
		)
	);

describe('HttpText', () => {
	it.effect('retries transient GET failures with backoff, including interrupted bodies', () =>
		Effect.gen(function* () {
			let requests = 0;
			const fiber = yield* fetchWith(() => {
				requests++;
				if (requests === 1) return new Response(null, { status: 502 });
				if (requests === 2) {
					return new Response(new ReadableStream({
						start: (controller) => controller.error(new Error('disconnected'))
					}));
				}
				return new Response('complete page');
			}).pipe(Effect.forkChild);

			yield* TestClock.adjust('1 second');
			assert.strictEqual(requests, 2);
			yield* TestClock.adjust('2 seconds');
			assert.strictEqual(yield* Fiber.join(fiber), 'complete page');
			assert.strictEqual(requests, 3);
		})
	);

	it.effect('fails after two retries and reports the final HTTP status', () =>
		Effect.gen(function* () {
			let requests = 0;
			const fiber = yield* fetchWith(() => {
				requests++;
				return new Response(null, { status: 503 });
			}).pipe(Effect.flip, Effect.forkChild);

			yield* TestClock.adjust('3 seconds');
			const error = yield* Fiber.join(fiber);
			assert.include(error.message, 'HTTP 503');
			assert.strictEqual(requests, 3);
		})
	);

	it.effect('does not retry missing pages, denied requests or server-directed backoff', () =>
		Effect.gen(function* () {
			for (const status of [403, 404, 429, 503]) {
				let requests = 0;
				const error = yield* fetchWith(() => {
					requests++;
					const headers = new globalThis.Headers();
					if (status === 503) headers.set('Retry-After', '60');
					return new Response(null, { status, headers });
				}).pipe(Effect.flip);

				assert.include(error.message, `HTTP ${status}`);
				assert.strictEqual(requests, 1);
			}
		})
	);

	it.effect('authenticates only GitHub API requests', () =>
		Effect.gen(function* () {
			const http = yield* HttpText;

			const githubResponse = yield* http.get(
				'https://api.github.com/repos/example/docs/git/trees/main'
			);
			const externalResponse = yield* http.get(
				'https://example.com/documentation'
			);

			assert.strictEqual(githubResponse, 'authenticated');
			assert.strictEqual(externalResponse, 'anonymous');
		}).pipe(
			Effect.provide(HttpTextLayer),
			Effect.provide(HttpClientTest),
			Effect.provide(GithubTokenTest)
		)
	);
});
