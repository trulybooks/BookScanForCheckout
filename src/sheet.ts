/**
 * 把一單的書寫回結帳 Google Sheet。
 *
 * 對應的 Apps Script 在 `apps_script/checkout_append.gs`——兩邊是一份合約，
 * 改了 payload 形狀就要一起改。
 */

const URL_KEY = 'bookScanCheckout_webAppUrl';
/** 登入密碼。沿用舊的鍵名，送單時一樣放在 payload 的 secret 欄位。 */
const SECRET_KEY = 'bookScanCheckout_secret';
/** 這組密碼在 Apps Script 裡對應的名字，只用來顯示；寫進備註的是 Apps Script 自己查的 */
const CASHIER_KEY = 'bookScanCheckout_cashier';

export interface OrderItem {
	isbn: string;
	title: string;
	/** 單價（一本的定價）。金額由試算表的公式 數量 × 單價 自己算。 */
	price: number;
	quantity: number;
}

/**
 * 這個前端需要的 Apps Script 版本。.gs 改了 payload 就把它的 API_VERSION 加一，這裡跟著改。
 * 版本 5 起用多組密碼登入、備註由 Apps Script 組（加上結帳人）。更舊的版本根本不認得
 * 這些密碼，會回「密鑰不符」，走不到版本檢查。
 * 版本 6 起購書金編號由 Apps Script 產生。版本 5 照樣寫得進去（備註用 creditNote，沒有編號），
 * 所以送單時只是黃字提醒，不當成失敗。
 */
const REQUIRED_API_VERSION = 6;

/** 付款方式。字串要跟試算表 M 欄的下拉選項一字不差（「台灣 Pay」有空格）。 */
export const PAYMENT_OPTIONS = ['現金', '轉帳', '刷卡', '台灣 Pay', '文化幣'] as const;
export type PaymentMethod = (typeof PAYMENT_OPTIONS)[number];

/** 整單共用的資料。購買日期不在這裡：由 Apps Script 在寫入時產生。訂單編號由試算表公式算。 */
export interface OrderInfo {
	name: string;
	carrier: string;
	payment: PaymentMethod;
	/** 店員自己打的備註，不含結帳人與購書金 */
	note: string;
	/** 購書金金額：0、100 或 300。版本 6 起 Apps Script 依這個產生編號、組備註 */
	credit: number;
	/**
	 * 「贈 300 元購書金編號」，沒有就空字串。只給版本 5 的 Apps Script 用（它把這段
	 * 原樣接在備註最後，編號由店長補）；版本 6 不讀這個，自己組。
	 */
	creditNote: string;
}

export type SubmitOutcome =
	/** note：實際寫進試算表的整段備註（Apps Script 組好的） */
	/** voucher：Apps Script 產生的購書金編號；沒有購書金或沒產生成功是空字串 */
	| { status: 'ok'; rows: number[]; date: string; note: string; voucher: string; warnings: string[] }
	| { status: 'unconfirmed' }
	| { status: 'error'; message: string };

function read(key: string): string {
	try {
		return localStorage.getItem(key) ?? '';
	} catch {
		return '';
	}
}

function write(key: string, value: string): void {
	try {
		localStorage.setItem(key, value.trim());
	} catch {
		/* 存不了就只能每次重填，不影響送單本身 */
	}
}

export const getWebAppUrl = () => read(URL_KEY);
export const getSecret = () => read(SECRET_KEY);
export const getCashier = () => read(CASHIER_KEY);
export const isLoggedIn = () => getWebAppUrl() !== '' && getSecret() !== '';

/** 解鎖成功、Apps Script 也認得這組密碼之後才存。只存在這台裝置。 */
export function saveLogin(url: string, password: string, cashier: string): void {
	write(URL_KEY, url);
	write(SECRET_KEY, password);
	write(CASHIER_KEY, cashier);
}

export function clearLogin(): void {
	try {
		[URL_KEY, SECRET_KEY, CASHIER_KEY].forEach(k => localStorage.removeItem(k));
	} catch {
		/* 清不掉也沒關係 */
	}
}

const PASSWORD_REJECTED_HELP =
	'Apps Script 不接受這組密碼：可能已經被停用，或 Apps Script 還沒更新到用密碼登入的版本。' +
	'請找管理者確認，或按右上角 ⚙️ 重新登入。';

function explain(message: string): string {
	return message === '密碼不符' || message === '密鑰不符' ? PASSWORD_REJECTED_HELP : message;
}

export type ConnectionResult = { ok: boolean; message: string; cashier?: string };

/**
 * 登入與「測試連線」：呼叫 doGet（唯讀，不寫任何東西），確認密碼還有效，並拿回對應的名字。
 *
 * fetch 跨網域預設不帶 Google 的登入 cookie，所以不會遇到瀏覽器直接開 …/exec 時
 * 「多個 Google 帳號一直重新導向」的問題。
 */
export async function testConnection(webAppUrl: string, password: string): Promise<ConnectionResult> {
	if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(webAppUrl)) {
		return { ok: false, message: '解出來的網址格式不對，請管理者重新產生密碼。' };
	}

	let parsed: { status?: string; message?: string; apiVersion?: number; nextRow?: number; cashier?: string };
	try {
		const res = await fetch(`${webAppUrl}?secret=${encodeURIComponent(password)}`, { redirect: 'follow' });
		if (!res.ok) return { ok: false, message: `伺服器回應 HTTP ${res.status}，Apps Script 的部署可能被換掉了，請找管理者。` };
		parsed = JSON.parse(await res.text());
	} catch {
		return { ok: false, message: '連不上 Apps Script。請確認網路，或請管理者確認部署的「誰可以存取」是「任何人」。' };
	}

	if (parsed.status !== 'ok') return { ok: false, message: explain(parsed.message || '原因不明') };
	const version = parsed.apiVersion ?? 1;
	if (version < REQUIRED_API_VERSION) {
		return { ok: false, message: `Apps Script 是舊版（版本 ${version}），請管理者貼上最新的 checkout_append.gs 並部署「新版本」。` };
	}
	return {
		ok: true,
		cashier: parsed.cashier ?? '',
		message: `連線正常：${parsed.cashier ?? ''}，Apps Script 版本 ${version}，下一單會寫在第 ${parsed.nextRow} 列。`
	};
}

/**
 * 送出一單。
 *
 * 用 text/plain 而不是 application/json：application/json 會觸發 CORS 預檢
 * （OPTIONS），而 Apps Script Web App 不處理預檢，請求直接失敗。text/plain 屬於
 * 「簡單請求」，不會有預檢。body 仍然是 JSON 字串，Apps Script 那端照樣 JSON.parse。
 *
 * 先試 cors 讀回應：Apps Script 會轉址到 script.googleusercontent.com，那個網域
 * 有送 `Access-Control-Allow-Origin: *`，所以通常讀得到，可以真的確認寫入成功。
 * 這對結帳很重要——賣出去卻沒記到帳是不能接受的。
 * 萬一環境不允許而擋下來，退回 no-cors 把單送出去，但誠實回報「無法確認」，
 * 讓店員自己去看試算表，而不是假裝成功。
 */
export async function submitOrder(
	webAppUrl: string,
	secret: string,
	order: OrderInfo,
	items: OrderItem[]
): Promise<SubmitOutcome> {
	const body = JSON.stringify({ secret, ...order, items });

	try {
		const res = await fetch(webAppUrl, {
			method: 'POST',
			headers: { 'Content-Type': 'text/plain;charset=utf-8' },
			body,
			redirect: 'follow'
		});

		if (!res.ok) {
			return { status: 'error', message: `伺服器回應 HTTP ${res.status}` };
		}

		const text = await res.text();
		let parsed: {
			status?: string; rows?: number[]; date?: string; note?: string; voucher?: string;
			warnings?: string[]; apiVersion?: number; message?: string;
		};
		try {
			parsed = JSON.parse(text);
		} catch {
			// 讀得到內容但不是預期的 JSON——通常是 Apps Script 回了登入或錯誤頁面
			return { status: 'error', message: 'Apps Script 回傳的不是預期內容，請確認部署的「誰可以存取」設為「任何人」' };
		}

		if (parsed.status === 'ok' && Array.isArray(parsed.rows)) {
			const version = parsed.apiVersion ?? 1;
			// 寫進去了就當成功（報錯只會讓人以為沒存、再送一次），舊版另外提醒
			const warnings = version < REQUIRED_API_VERSION
				? [`Apps Script 是舊版（版本 ${version}），沒有自動產生購書金編號，請店長在試算表補上。請管理者更新。這一單已經寫入，不要再送一次。`]
				: [];
			// Apps Script 自己的提醒（例如購書金流水號讀不到）
			if (Array.isArray(parsed.warnings)) warnings.push(...parsed.warnings.map(String));
			return {
				status: 'ok', rows: parsed.rows, date: parsed.date ?? '', note: parsed.note ?? '',
				voucher: parsed.voucher ?? '', warnings
			};
		}

		return { status: 'error', message: explain(parsed.message || '寫入失敗（原因不明）') };
	} catch {
		// 走到這裡多半是 CORS 把回應擋掉了，不代表沒送出去。
		// 用 no-cors 再送一次會重複寫入，所以不重送——改成誠實回報無法確認。
		return { status: 'unconfirmed' };
	}
}
