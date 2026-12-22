/**
 * Smoke test for the phone server (server/wa-server.mjs).
 *
 * Zips an example chat into a temporary chats folder, starts the server on a
 * spare port against it, and checks the endpoints the mobile UI uses.
 * Needs a web build first (`npm run build`).
 *
 *   node scripts/test-phone-server.mjs
 */
import { spawn } from 'node:child_process';
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXAMPLE = path.join(ROOT, 'examples/chats/android-private-chat');
const PORT = 8199;
const BASE = `http://127.0.0.1:${PORT}`;

const tmp = await mkdtemp(path.join(os.tmpdir(), 'cbb-server-test-'));
const chatsDir = path.join(tmp, 'chats');
const cacheDir = path.join(tmp, 'cache');

const authFile = path.join(tmp, 'auth.json');
const TEST_PIN = '482913';

let server;
let failed = false;
let output = '';

function startServer() {
	const child = spawn(process.execPath, [path.join(ROOT, 'server/wa-server.mjs')], {
		env: {
			...process.env,
			WA_DIR: chatsDir,
			WA_CACHE: cacheDir,
			WA_AUTH: authFile,
			WA_PORT: String(PORT),
		},
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	child.stdout.on('data', (d) => (output += d));
	child.stderr.on('data', (d) => (output += d));
	return child;
}

async function waitUp(url) {
	for (let i = 0; i < 50; i++) {
		await new Promise((r) => setTimeout(r, 200));
		if (await fetch(url).then((r) => r.ok, () => false)) return true;
	}
	return false;
}

function check(name, ok, detail = '') {
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
	if (!ok) failed = true;
}

try {
	// Build a WhatsApp-style export ZIP from the example folder
	const zip = new JSZip();
	for (const name of await readdir(EXAMPLE)) {
		zip.file(name, await readFile(path.join(EXAMPLE, name)));
	}
	await mkdir(chatsDir);
	await writeFile(
		path.join(chatsDir, 'WhatsApp Chat - Alice.zip'),
		await zip.generateAsync({ type: 'nodebuffer' }),
	);

	server = startServer();
	const up = await waitUp(`${BASE}/api/library`);
	check('server starts', up, up ? '' : output.trim().slice(-300));
	if (!up) throw new Error('server did not start');

	const library = await (await fetch(`${BASE}/api/library`)).json();
	check('library lists the chat', library.chats?.length === 1);
	const id = library.chats[0].id;

	const manifestRes = await fetch(`${BASE}/api/chats/${id}/manifest`);
	const manifest = await manifestRes.json();
	const names = manifest.files?.map((f) => f.p) ?? [];
	check('manifest lists the export files', names.length >= 5, `${names.length} files`);

	const txt = names.find((n) => n.endsWith('.txt'));
	const txtRes = await fetch(
		`${BASE}/api/chats/${id}/file/${txt.split('/').map(encodeURIComponent).join('/')}`,
	);
	check('chat text is served', txtRes.ok && (await txtRes.text()).length > 0);

	const img = names.find((n) => n.endsWith('.jpg'));
	const rangeRes = await fetch(
		`${BASE}/api/chats/${id}/file/${encodeURIComponent(img)}`,
		{ headers: { Range: 'bytes=0-9' } },
	);
	check(
		'media supports range requests',
		rangeRes.status === 206 && (await rangeRes.arrayBuffer()).byteLength === 10,
	);

	const traversal = await fetch(`${BASE}/api/chats/${id}/file/..%2F..%2Fsecret`);
	check('path traversal is rejected', traversal.status === 400);

	// fetch() can't override Host, so use node:http for the DNS-rebinding check
	const foreignStatus = await new Promise((resolve, reject) => {
		http
			.get(
				{
					host: '127.0.0.1',
					port: PORT,
					path: '/api/library',
					headers: { Host: 'evil.example.com' },
				},
				(res) => {
					res.resume();
					resolve(res.statusCode);
				},
			)
			.on('error', reject);
	});
	check('unknown Host header is rejected', foreignStatus === 421);

	const page = await fetch(`${BASE}/`);
	check(
		'web app is served',
		page.ok && (await page.text()).includes('Chat Backup Browser'),
	);

	// ── PIN lock ──
	server.kill();
	await new Promise((r) => server.once('exit', r));
	const setPin = spawn(process.execPath, [path.join(ROOT, 'server/wa-server.mjs'), '--set-pin'], {
		env: { ...process.env, WA_CACHE: cacheDir, WA_AUTH: authFile },
		stdio: ['pipe', 'ignore', 'pipe'],
	});
	setPin.stdin.end(`${TEST_PIN}\n`);
	const pinExit = await new Promise((r) => setPin.once('exit', r));
	check('PIN can be set', pinExit === 0);

	server = startServer();
	await waitUp(`${BASE}/favicon.ico`);

	const locked = await fetch(`${BASE}/api/library`);
	check('API needs a login once a PIN is set', locked.status === 401);
	const lockedPage = await fetch(`${BASE}/`);
	check(
		'app page shows the PIN form instead',
		lockedPage.status === 401 && (await lockedPage.text()).includes('name="pin"'),
	);
	const icon = await fetch(`${BASE}/apple-touch-icon.png`);
	check('Home Screen icon stays public', icon.ok);

	const login = (pin) =>
		fetch(`${BASE}/login`, {
			method: 'POST',
			body: new URLSearchParams({ pin }),
			redirect: 'manual',
		});
	const wrong = await login('0000');
	check('wrong PIN is refused', wrong.status === 401 && !wrong.headers.get('set-cookie'));

	const ok = await login(TEST_PIN);
	const cookie = ok.headers.get('set-cookie') || '';
	check(
		'right PIN logs in with a private cookie',
		ok.status === 303 && /HttpOnly/.test(cookie) && /Secure/.test(cookie),
	);
	const session = cookie.split(';')[0];
	const unlocked = await fetch(`${BASE}/api/library`, { headers: { Cookie: session } });
	check('logged-in phone reaches the API', unlocked.ok);
	const forged = await fetch(`${BASE}/api/library`, {
		headers: { Cookie: 'cbb_session=forged' },
	});
	check('made-up cookie is refused', forged.status === 401);

	// Open every login first and send the PINs together, so none may slip past the lockout
	const pending = Array.from({ length: 20 }, () => {
		const req = http.request(`${BASE}/login`, {
			method: 'POST',
			agent: false,
			headers: {
				'Content-Type': 'application/x-www-form-urlencoded',
				'Content-Length': 8,
			},
		});
		const status = new Promise((resolve, reject) => {
			req.on('error', reject);
			req.on('response', (res) => {
				res.resume();
				resolve(res.statusCode);
			});
		});
		req.flushHeaders();
		return { req, status };
	});
	await new Promise((r) => setTimeout(r, 1000));
	for (const { req } of pending) req.end('pin=1111');
	const statuses = await Promise.all(pending.map((p) => p.status));
	const tried = statuses.filter((s) => s === 401).length;
	check(
		'simultaneous logins get no extra guesses',
		tried === 5 && statuses.filter((s) => s === 429).length === 15,
		`${tried} of 20 tried`,
	);
	const lockedOut = await login(TEST_PIN);
	check('after 5 wrong tries even the right PIN waits', lockedOut.status === 429);
} catch (err) {
	check('smoke test ran', false, err.message);
} finally {
	server?.kill();
	await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

process.exit(failed ? 1 : 0);
