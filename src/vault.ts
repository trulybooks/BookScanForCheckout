/**
 * 用密碼解開 Apps Script 的 /exec 網址。
 *
 * 網址不進 repo 的明文：tools/make-access.mjs 把它分別用店主自訂的每一組密碼加密，結果寫進
 * src/access.ts。網頁只帶著加密後的內容，店員輸入密碼才解得開。
 *
 * - 金鑰：PBKDF2-SHA256（iterations 見 access.ts，60 萬次）從密碼導出 AES-256 金鑰。
 *   每猜一次都要做這麼多次運算，離線暴力猜不完。
 * - 加密：AES-GCM。解錯密碼時驗證標籤不符、直接失敗，所以不會解出一串亂碼當網址。
 * - 所有項目共用一個 salt：這樣登入時只要導出一次金鑰，再逐項試解（每項很快），
 *   手機上不會因為密碼組數變多而變慢。
 *
 * 能不能寫入，最後還是 Apps Script 依指令碼屬性 PASSWORDS 決定。這裡解得開只代表
 * 「這組密碼曾經發過」，被刪掉的密碼一樣解得開網址，但送單會被擋下。
 */
import { ACCESS } from './access.js';

export interface AccessFile {
	v: 1;
	iterations: number;
	/** base64 */
	salt: string;
	entries: { iv: string; ct: string }[];
}

/**
 * 全形半形統一、轉小寫、去掉空白、連字號與看不見的字元。大小寫打錯、漏打連字號、
 * 貼上時夾帶空白都沒關係；中文密碼也照樣能用。
 * Apps Script（normalizePassword_）與 tools/make-access.mjs 用同一個規則，三邊要一起改。
 */
export function normalizePassword(raw: string): string {
	return raw.normalize('NFKC').toLowerCase().replace(/[\s\u200B-\u200D\u2060\uFEFF-]/g, '');
}

const b64 = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));

export const accessConfigured = () => ACCESS.entries.length > 0;

/** 解得開就回傳網址，密碼不對回傳 null。 */
export async function unlockUrl(password: string, access: AccessFile = ACCESS): Promise<string | null> {
	const pw = normalizePassword(password);
	if (!pw || access.entries.length === 0) return null;

	const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveKey']);
	const key = await crypto.subtle.deriveKey(
		{ name: 'PBKDF2', hash: 'SHA-256', salt: b64(access.salt), iterations: access.iterations },
		base,
		{ name: 'AES-GCM', length: 256 },
		false,
		['decrypt']
	);

	for (const entry of access.entries) {
		try {
			const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64(entry.iv) }, key, b64(entry.ct));
			return new TextDecoder().decode(plain);
		} catch {
			// 不是這一項的密碼，試下一項
		}
	}
	return null;
}
