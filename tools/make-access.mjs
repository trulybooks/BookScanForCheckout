#!/usr/bin/env node
/**
 * 把 Apps Script 的 /exec 網址用「你自己訂的」每一組密碼加密進 src/access.ts。
 * 這個工具不產生密碼。
 *
 * 用法（macOS，要在自己開的「終端機」視窗跑，因為要互動輸入密碼）：
 *   1. 先把 …/exec 網址複製到剪貼簿
 *   2. node tools/make-access.mjs          全部重新設定（舊密碼全部失效）
 *      node tools/make-access.mjs --add    多加幾組，其他密碼不變
 *   3. 依序輸入名字、密碼（輸入時不顯示，要打兩次）。名字留空按 Enter 就結束
 *   4. 跑完後，剪貼簿裡就是要貼進 Apps Script 指令碼屬性 PASSWORDS 的 JSON
 *
 * 網址從剪貼簿讀、密碼用隱藏輸入，都不從參數帶，免得留在 shell 的歷史紀錄裡。
 * 不寫任何明文檔案。
 *
 * 加密方式與網頁端 src/vault.ts 一致：PBKDF2-SHA256 → AES-256-GCM，全部共用一個 salt。
 */
import { webcrypto as crypto } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ACCESS_TS = join(ROOT, 'src', 'access.ts');
const ITERATIONS = 600000;
/**
 * 密碼最短長度（整理後的字數）。店主 2026-12-15 決定用 6 個字，知道風險：
 * 加密後的網址是公開的，6 個字的密碼可以在幾小時到幾天內被離線猜出來；猜出來就能
 * 寫入，直到那組密碼從指令碼屬性被刪掉。避開生日、單字、店名這類有規律的密碼。
 */
const MIN_LENGTH = 6;

/**
 * 跟網頁（src/vault.ts）、Apps Script（normalizePassword_）同一個規則：
 * 全形半形統一、轉小寫、去掉空白、連字號與看不見的字元。
 */
const normalizePassword = raw =>
	String(raw || '').normalize('NFKC').toLowerCase().replace(/[\s​-‍⁠﻿-]/g, '');
const b64 = buf => Buffer.from(buf).toString('base64');

function fail(message) {
	console.error('✗ ' + message);
	process.exit(1);
}

// ---------- 終端機輸入 ----------
// 用同一個 stdin 讀所有輸入；隱藏模式下不回顯字元。
// 打完的行先排隊：一次貼上好幾行時，還沒問到的那幾行不能丟掉
let buffer = '';
let waiting = null;
let hidden = false;
const queue = [];
process.stdin.setEncoding('utf8');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', chunk => {
	for (const ch of chunk) {
		if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); } // Ctrl+C
		if (ch === '\r' || ch === '\n') {
			process.stdout.write('\n');
			const line = buffer; buffer = '';
			if (waiting) { const resolve = waiting; waiting = null; resolve(line); }
			else queue.push(line);
		} else if (ch === '\u007f' || ch === '\b') {
			if (buffer) {
				buffer = [...buffer].slice(0, -1).join('');
				if (!hidden) process.stdout.write('\b \b');
			}
		} else {
			buffer += ch;
			if (!hidden) process.stdout.write(ch);
		}
	}
});
function ask(prompt, { secret = false } = {}) {
	process.stdout.write(prompt);
	hidden = secret;
	if (queue.length) {
		process.stdout.write('\n');
		return Promise.resolve(queue.shift());
	}
	return new Promise(resolve => { waiting = resolve; });
}

// ---------- 加密 ----------
async function deriveKey(password, salt, iterations) {
	const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(normalizePassword(password)), 'PBKDF2', false, ['deriveKey']);
	return crypto.subtle.deriveKey(
		{ name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
		base,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt']
	);
}

async function encryptFor(password, url, salt, iterations) {
	const key = await deriveKey(password, salt, iterations);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(url));
	// 馬上解一次，確認寫出去的東西網頁解得開
	const back = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct));
	if (back !== url) fail('加密自我檢查失敗');
	return { iv: b64(iv), ct: b64(ct) };
}

/** 新密碼是不是已經能解開現有的某一項（重複了） */
async function alreadyUsed(password, access, salt) {
	const key = await deriveKey(password, salt, access.iterations);
	for (const e of access.entries) {
		try {
			await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(e.iv, 'base64') }, key, Buffer.from(e.ct, 'base64'));
			return true;
		} catch { /* 不是這一項 */ }
	}
	return false;
}

function readExisting() {
	const text = readFileSync(ACCESS_TS, 'utf8');
	return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
}

function writeAccess(access) {
	writeFileSync(ACCESS_TS,
		'// 由 tools/make-access.mjs 產生，不要手改。\n' +
		'// 這裡只有用各組密碼加密過的 Apps Script 網址，沒有網址或密碼的明文。\n' +
		"import type { AccessFile } from './vault.js';\n\n" +
		'export const ACCESS: AccessFile = ' + JSON.stringify(access, null, '\t') + ';\n');
}

// ---------------- main ----------------
if (!process.stdin.isTTY) fail('請在自己開的「終端機」視窗裡執行，這個工具要互動輸入密碼。');
const adding = process.argv[2] === '--add';

let url = '';
try {
	url = execFileSync('pbpaste', { encoding: 'utf8' }).trim();
} catch {
	fail('讀不到剪貼簿（這個工具要在 Mac 上跑）');
}
if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(url)) {
	fail('剪貼簿裡不是 Apps Script 的網址。請先複製 https://script.google.com/macros/s/…/exec 再跑一次。');
}
console.log('✓ 已從剪貼簿讀到 Apps Script 網址');

let access;
if (adding) {
	access = readExisting();
	if (!access.salt || access.entries.length === 0) fail('還沒有任何密碼，不能用 --add。先不加 --add 設定全部。');
	console.log(`目前已有 ${access.entries.length} 組密碼，這次會再加上新的。`);
} else {
	access = { v: 1, iterations: ITERATIONS, salt: b64(crypto.getRandomValues(new Uint8Array(16))), entries: [] };
	console.log('這次會重新設定全部密碼，舊的密碼都會失效。');
}
const salt = Buffer.from(access.salt, 'base64');
console.log(`密碼至少 ${MIN_LENGTH} 個字（大小寫、空白、連字號不算）。名字留空按 Enter 就結束。\n`);

const issued = [];
const seen = new Set();
for (;;) {
	const name = (await ask(`第 ${issued.length + 1} 組的名字（會寫進備註「結帳：名字」）：`)).trim();
	if (!name) break;
	const pw = await ask('  密碼（輸入時不顯示）：', { secret: true });
	const norm = normalizePassword(pw);
	if ([...norm].length < MIN_LENGTH) {
		console.log(`  ✗ 太短了（${[...norm].length} 個字），至少要 ${MIN_LENGTH} 個字。這組沒有加，請重新輸入。\n`);
		continue;
	}
	const again = await ask('  再輸入一次：', { secret: true });
	if (normalizePassword(again) !== norm) {
		console.log('  ✗ 兩次不一樣。這組沒有加，請重新輸入。\n');
		continue;
	}
	if (seen.has(norm) || (adding && await alreadyUsed(pw, access, salt))) {
		console.log('  ✗ 這組密碼已經有人用了，每個人要不同的密碼。\n');
		continue;
	}
	seen.add(norm);
	access.entries.push(await encryptFor(pw, url, salt, access.iterations));
	issued.push({ name, password: norm });
	console.log(`  ✓ ${name} 加好了\n`);
}

if (issued.length === 0) fail('一組都沒有加，什麼都沒改。');

// 項目順序打亂，從 access.ts 看不出哪一項是後來加的
access.entries.sort(() => crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32 - 0.5);
writeAccess(access);

const pairs = Object.fromEntries(issued.map(({ name, password }) => [password, name]));
const clip = adding ? JSON.stringify(pairs).slice(1, -1) : JSON.stringify(pairs);
execFileSync('pbcopy', { input: clip });

console.log(`✓ 設定了 ${issued.length} 組（${issued.map(i => i.name).join('、')}）。src/access.ts 已更新，只有加密後的內容。`);
if (adding) {
	console.log('✓ 剪貼簿裡是新加的這幾項。到 Apps Script →（齒輪）專案設定 → 指令碼屬性 → PASSWORDS，');
	console.log('  在最後的 } 前面先打一個逗號，再貼上。不要整個取代，否則舊密碼會失效。');
} else {
	console.log('✓ 剪貼簿裡是 PASSWORDS 的值。到 Apps Script →（齒輪）專案設定 → 指令碼屬性，');
	console.log('  新增（或整個取代）PASSWORDS，貼上。');
}
console.log('  貼完之後隨便複製別的東西，把剪貼簿蓋掉。');
process.exit(0);
