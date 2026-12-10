/**
 * "Sign in with Google" for the desktop app, run entirely in the main process.
 *
 * Google refuses sign-in inside embedded browsers such as this window, so the flow follows RFC 8252:
 * the system browser shows Google's account picker, Google redirects to a one-shot listener on 127.0.0.1,
 * and the main process trades the code for an ID token (PKCE S256, state, nonce). The auth API verifies
 * the ID token and answers with a handoff code or a 2FA challenge, which the sign-in page finishes.
 * The Google ID token never reaches web content.
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { net, shell, WebFrameMain } from 'electron';
import { createServer, ServerResponse } from 'http';
import { AddressInfo } from 'net';

import { isUspacyUrl } from './uspacyOrigin';

// Google "Desktop app" OAuth client, injected at build time (webpack.config.ts). Google treats desktop
// clients as public: the secret ships in the binary and is not confidential, so PKCE is what protects the code.
declare const __GOOGLE_DESKTOP_CLIENT_ID__: string;
declare const __GOOGLE_DESKTOP_CLIENT_SECRET__: string;

const GOOGLE_AUTHORIZATION_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const USPACY_GOOGLE_TOKEN_PATH = '/auth/v1/auth/google/token';
// The literal address, not "localhost": Google notes that "localhost" can trip local firewalls
const LOOPBACK_ADDRESS = '127.0.0.1';
export const CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Why the flow stopped before the auth API answered:
 * - not_configured: the build has no Desktop OAuth client;
 * - forbidden: the request did not come from a top-level Uspacy page;
 * - cancelled: a newer attempt replaced this one;
 * - timeout: the browser did not come back within 5 minutes;
 * - access_denied: the user declined on Google's page;
 * - google_failed: Google returned an error or no ID token;
 * - failed: the browser could not be opened or a request did not complete.
 */
export type GoogleSignInError = 'not_configured' | 'forbidden' | 'cancelled' | 'timeout' | 'access_denied' | 'google_failed' | 'failed';

export interface GoogleSignInResult {
	// HTTP status of the the auth API response, or 0 when the flow stopped before it
	status: number;
	// JSON body of the the auth API response ({handoffCode, domain}, {twoFactorRequired, pendingToken} or an error), or null
	body: unknown;
	error?: GoogleSignInError;
}

export interface GoogleSignInOptions {
	// Origin of the Uspacy page that asked (auth.uspacy.<cluster> or a portal); the auth API's /auth/v1 is served on every Uspacy host
	origin: string;
	// The window's user agent, so the new session is recorded as the desktop app
	userAgent?: string;
	// Called once the browser has come back with Google's answer
	onCallback?: () => void;
}

export const googleSignInFailure = (error: GoogleSignInError): GoogleSignInResult => ({ status: 0, body: null, error });

export const randomToken = () => randomBytes(32).toString('base64url');
export const pkceChallenge = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

const safeEqual = (left: string, right: string) => {
	const a = Buffer.from(left);
	const b = Buffer.from(right);
	return a.length === b.length && timingSafeEqual(a, b);
};

export class LoopbackError extends Error {
	constructor(readonly reason: 'timeout' | 'cancelled') {
		super(reason);
	}
}

export interface LoopbackCallback {
	code?: string;
	error?: string;
}

export interface LoopbackListener {
	redirectUri: string;
	// Resolves with the first request whose state matches; rejects with LoopbackError on timeout or abort
	callback: Promise<LoopbackCallback>;
	close: () => void;
}

const RETURN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Uspacy</title>
<style>body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;text-align:center}</style>
</head>
<body>
<main><h1>Return to Uspacy</h1><p>You can close this tab and continue in the Uspacy app.</p></main>
</body>
</html>
`;

const PAGE_HEADERS = {
	'Content-Type': 'text/html; charset=utf-8',
	// No scripts, forms or navigation from the page
	'Content-Security-Policy': 'sandbox',
	'Referrer-Policy': 'no-referrer',
	'X-Content-Type-Options': 'nosniff',
	'Cache-Control': 'no-store',
	Connection: 'close',
};

const refuse = (res: ServerResponse, status: number) => {
	res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' });
	res.end(status === 404 ? 'Not found' : 'Invalid request');
};

// Listens on 127.0.0.1 on a free port for Google's redirect (RFC 8252 §7.3). Only a GET of "/" with the
// expected state is accepted, and only once; the browser then gets a static page and the listener closes.
export const startLoopbackListener = async (expectedState: string, timeoutMs: number, signal: AbortSignal): Promise<LoopbackListener> => {
	if (signal.aborted) throw new LoopbackError('cancelled');
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, LOOPBACK_ADDRESS, () => {
			server.off('error', reject);
			resolve();
		});
	});
	// A newer attempt may have started while this one was binding
	if (signal.aborted) {
		server.close();
		throw new LoopbackError('cancelled');
	}
	const host = `${LOOPBACK_ADDRESS}:${(server.address() as AddressInfo).port}`;

	let resolveCallback!: (value: LoopbackCallback) => void;
	let rejectCallback!: (reason: LoopbackError) => void;
	const callback = new Promise<LoopbackCallback>((resolve, reject) => {
		resolveCallback = resolve;
		rejectCallback = reject;
	});
	// The caller awaits this only after opening the browser; a timeout before that must not count as unhandled
	callback.catch(() => undefined);

	let settled = false;
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		clearTimeout(timer);
		signal.removeEventListener('abort', onAbort);
		server.close();
		server.closeAllConnections();
	};
	const fail = (reason: LoopbackError['reason']) => {
		if (settled) return;
		settled = true;
		close();
		rejectCallback(new LoopbackError(reason));
	};
	const onAbort = () => fail('cancelled');

	server.on('request', (req, res) => {
		if (settled || req.method !== 'GET' || req.headers.host !== host) return refuse(res, 400);
		let url: URL;
		try {
			url = new URL(req.url || '/', `http://${host}`);
		} catch {
			return refuse(res, 400);
		}
		if (url.pathname !== '/') return refuse(res, 404);
		const state = url.searchParams.get('state');
		if (!state || !safeEqual(state, expectedState)) return refuse(res, 400);

		settled = true;
		clearTimeout(timer);
		const result: LoopbackCallback = {
			code: url.searchParams.get('code') || undefined,
			error: url.searchParams.get('error') || undefined,
		};
		// Close after the page has been sent (or the browser went away), then hand over the result
		res.once('close', () => {
			close();
			resolveCallback(result);
		});
		res.writeHead(200, PAGE_HEADERS);
		res.end(RETURN_PAGE);
	});

	// close() reads timer, but no request, timeout or abort is handled before this synchronous block ends
	const timer = setTimeout(() => fail('timeout'), timeoutMs);
	signal.addEventListener('abort', onAbort, { once: true });
	return { redirectUri: `http://${host}`, callback, close };
};

const buildAuthorizationUrl = (params: { clientId: string; redirectUri: string; challenge: string; state: string; nonce: string }) => {
	const url = new URL(GOOGLE_AUTHORIZATION_URL);
	url.search = new URLSearchParams({
		client_id: params.clientId,
		redirect_uri: params.redirectUri,
		response_type: 'code',
		scope: 'openid email profile',
		code_challenge: params.challenge,
		code_challenge_method: 'S256',
		state: params.state,
		nonce: params.nonce,
		prompt: 'select_account',
	}).toString();
	return url.toString();
};

const exchangeCodeForIdToken = async (
	params: { code: string; clientId: string; clientSecret: string; verifier: string; redirectUri: string },
	signal: AbortSignal,
): Promise<string | null> => {
	const response = await net.fetch(GOOGLE_TOKEN_URL, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
		body: new URLSearchParams({
			code: params.code,
			client_id: params.clientId,
			client_secret: params.clientSecret,
			code_verifier: params.verifier,
			redirect_uri: params.redirectUri,
			grant_type: 'authorization_code',
		}).toString(),
		credentials: 'omit',
		signal,
	});
	if (!response.ok) return null;
	const body = (await response.json().catch(() => null)) as { id_token?: unknown } | null;
	return typeof body?.id_token === 'string' ? body.id_token : null;
};

const signInToUspacy = async (
	params: { origin: string; idToken: string; nonceRaw: string; userAgent?: string },
	signal: AbortSignal,
): Promise<GoogleSignInResult> => {
	const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
	if (params.userAgent) headers['User-Agent'] = params.userAgent;
	const response = await net.fetch(`${params.origin}${USPACY_GOOGLE_TOKEN_PATH}`, {
		method: 'POST',
		headers,
		body: JSON.stringify({ idToken: params.idToken, nonce: params.nonceRaw, transport: 'handoff', rememberMe: true }),
		credentials: 'omit',
		signal,
	});
	const body: unknown = await response.json().catch(() => null);
	return { status: response.status, body };
};

let currentAttempt: AbortController | undefined;

// Runs the whole flow and resolves with the auth API's answer. It never rejects and never logs:
// failures before the auth API answers resolve with status 0 and an error code.
export const signInWithGoogle = async (options: GoogleSignInOptions): Promise<GoogleSignInResult> => {
	const clientId = __GOOGLE_DESKTOP_CLIENT_ID__;
	const clientSecret = __GOOGLE_DESKTOP_CLIENT_SECRET__;
	if (!clientId || !clientSecret) return googleSignInFailure('not_configured');

	// A new click replaces the attempt that is still waiting for the browser
	currentAttempt?.abort();
	const attempt = new AbortController();
	currentAttempt = attempt;
	const { signal } = attempt;

	let listener: LoopbackListener | undefined;
	try {
		const verifier = randomToken();
		const state = randomToken();
		// Google gets only its hash; the auth API gets the raw value and checks sha256hex(nonce) against the ID token
		const nonceRaw = randomToken();
		listener = await startLoopbackListener(state, CALLBACK_TIMEOUT_MS, signal);
		const { redirectUri } = listener;
		const challenge = pkceChallenge(verifier);
		await shell.openExternal(buildAuthorizationUrl({ clientId, redirectUri, challenge, state, nonce: sha256Hex(nonceRaw) }));

		const { code, error } = await listener.callback;
		options.onCallback?.();
		if (!code) return googleSignInFailure(error === 'access_denied' ? 'access_denied' : 'google_failed');

		const idToken = await exchangeCodeForIdToken({ code, clientId, clientSecret, verifier, redirectUri }, signal);
		if (!idToken) return googleSignInFailure('google_failed');
		return await signInToUspacy({ origin: options.origin, idToken, nonceRaw, userAgent: options.userAgent }, signal);
	} catch (e) {
		if (e instanceof LoopbackError) return googleSignInFailure(e.reason);
		return googleSignInFailure(signal.aborted ? 'cancelled' : 'failed');
	} finally {
		listener?.close();
		if (currentAttempt === attempt) currentAttempt = undefined;
	}
};

// Entry point for the IPC handler. Any frame can send IPC, so only a top-level page on a Uspacy origin may
// start a sign-in: the auth host or a portal, which mounts the sign-in page at /auth/ for logged-out users.
export const signInWithGoogleFromFrame = async (
	frame: Pick<WebFrameMain, 'origin' | 'parent'> | null,
	options: Omit<GoogleSignInOptions, 'origin'>,
): Promise<GoogleSignInResult> => {
	if (!frame || frame.parent || !isUspacyUrl(frame.origin)) return googleSignInFailure('forbidden');
	return signInWithGoogle({ ...options, origin: frame.origin });
};
