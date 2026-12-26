import { Config, Context, Effect, Layer, Schedule } from 'effect';
import * as Option from 'effect/Option';
import { Headers, HttpClient, HttpClientRequest } from 'effect/unstable/http';

import { HttpFetchError } from './errors.ts';

const defaultUserAgent =
	'mydb-doc-scraper/1.0 (+https://github.com/josephyoung/mydb)';
const githubApiUrlPrefix = 'https://api.github.com/';

export class HttpText extends Context.Service<
	HttpText,
	{
		readonly get: (
			url: string,
			accept?: string
		) => Effect.Effect<string, HttpFetchError>;
	}
>()('@mydb/scraper/HttpText') {}

export const HttpTextLayer: Layer.Layer<
	HttpText,
	never,
	HttpClient.HttpClient
> = Layer.effect(
	HttpText,
	Effect.gen(function* () {
		const githubToken = yield* Config.option(
			Config.redacted('GITHUB_TOKEN')
		).pipe(Effect.orDie);
		const client = (yield* HttpClient.HttpClient).pipe(
			HttpClient.followRedirects(),
			HttpClient.filterStatusOk
		);

		const get = Effect.fn('HttpText.get')(function* (
			url: string,
			accept =
				'text/markdown, text/plain, application/vnd.github+json;q=0.9, application/json;q=0.9, application/xml;q=0.8, text/xml;q=0.8, text/html;q=0.7'
		) {
			let request = HttpClientRequest.get(url).pipe(
				HttpClientRequest.accept(accept),
				HttpClientRequest.setHeader('User-Agent', defaultUserAgent)
			);
			if (url.startsWith(githubApiUrlPrefix) && Option.isSome(githubToken)) {
				request = request.pipe(
					HttpClientRequest.bearerToken(githubToken.value)
				);
			}
			return yield* client.execute(request).pipe(
				Effect.flatMap((response) => response.text),
				Effect.retry({
					times: 2,
					schedule: Schedule.exponential('1 second'),
					while: ({ reason }) => {
						if (reason._tag === 'TransportError') return true;
						if (reason._tag === 'DecodeError') return true;
						if (reason._tag !== 'StatusCodeError') return false;
						const { headers, status } = reason.response;
						// Leave rate limits and server-directed backoff to a future refresh.
						return !Headers.has(headers, 'retry-after') &&
							[408, 500, 502, 503, 504].includes(status);
					}
				}),
				Effect.mapError(
					(cause) =>
						new HttpFetchError({
							url,
							message: `GET ${url} failed: ${cause.reason._tag}${
								cause.response ? ` (HTTP ${cause.response.status})` : ''
							}`,
							cause
						})
				)
			);
		});

		return HttpText.of({ get });
	})
);
