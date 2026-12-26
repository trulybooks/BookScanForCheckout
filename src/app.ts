import { ScannerService, ScanTarget } from './scanner.js';
import { UIUtils } from './utils.js';
import { Catalog, CatalogBook, normalizeISBN } from './catalog.js';
import { calculateTotals, OrderLine, OrderTotals } from './pricing.js';
import { getWebAppUrl, getSecret, getCashier, isLoggedIn, saveLogin, clearLogin, submitOrder, testConnection, OrderItem, OrderInfo, SubmitOutcome, PAYMENT_OPTIONS, PaymentMethod } from './sheet.js';
import { unlockUrl, accessConfigured } from './vault.js';
import { CoverPhoto, makeThumbnail, nameCoverFile, saveCoversToDevice } from './coverPhoto.js';
import { renderReceipt } from './receiptImage.js';
import { GoodsCatalog, GoodsItem, parsePrice } from './goods.js';

/** 表單上的一列書。查詢前只有店員輸入的內容。 */
interface BookRow {
	id: number;
	isbn: string;
	title: string;
	/** 查詢後的候選書；null 表示還沒查過 */
	candidates: CatalogBook[] | null;
	/** 選中的候選 index；只有一本候選時自動選 0 */
	selected: number | null;
	/** 同一本買幾本，預設 1 */
	quantity: number;
	/**
	 * 書目裡查不到時，店長手動補的資料。可能是漏入庫的商品，照樣要能賣、要能記帳，
	 * 所以不排除，而是讓店長把書名、定價、新舊填完整。查得到的書是 undefined。
	 */
	manual?: ManualEntry;
}

interface ManualEntry {
	isbn: string;
	title: string;
	/** 保留輸入框的原始字串，驗證在 manualBook() 做 */
	price: string;
	used: boolean;
}

const MAX_MANUAL_PRICE = 100000;

/**
 * 手動資料填完整了才回傳一本書。書名與 ISBN 至少要有一個（店長確認：前面掃的是 ISBN
 * 就只帶 ISBN、打的是書名就只帶書名，另一個空著沒關係）；定價是必填的正整數。
 */
function manualBook(m: ManualEntry | undefined): CatalogBook | null {
	if (!m) return null;
	const title = m.title.trim();
	const isbn = normalizeISBN(m.isbn);
	const price = Number(m.price);
	if (!title && !isbn) return null;
	if (!Number.isInteger(price) || price < 1 || price > MAX_MANUAL_PRICE) return null;
	return {
		isbn,
		title,
		author: '',
		price,
		condition: `${m.used ? '舊書' : '新書'}・手動`,
		isUsed: m.used
	};
}

const MAX_QUANTITY = 99;

/** 已經為了哪一版重新載入過（sessionStorage） */
const RELOADED_FOR_KEY = 'bookScanCheckout_reloadedFor';

/** 商品表上沒有的商品：店員手打品名與售價。 */
interface CustomGoods {
	id: number;
	name: string;
	/** 保留輸入框的原始字串，驗證在 customGoodsBook() 做 */
	price: string;
	quantity: number;
}

/** 商品表的一項，借 CatalogBook 的形狀走完計價、寫入、截圖。F 欄寫品號。 */
const goodsBook = (g: GoodsItem): CatalogBook => ({
	isbn: g.code,
	title: g.name,
	author: '',
	price: g.price,
	condition: g.category,
	isUsed: false,
	isGoods: true
});

/** 手打的商品：品名、售價都填好才算數。沒有品號，F 欄留空。 */
function customGoodsBook(c: CustomGoods): CatalogBook | null {
	const name = c.name.trim();
	const price = parsePrice(c.price);
	if (!name || price === null || price > MAX_MANUAL_PRICE) return null;
	return { isbn: '', title: name, author: '', price, condition: '商品・手動', isUsed: false, isGoods: true };
}

const isBlankCustom = (c: CustomGoods) => !c.name.trim() && !c.price.trim();

/** 「顧客4827」：1000–9999 的隨機數字，只是讓同一天的單分得出來，不保證唯一。 */
const randomCustomerName = () => `顧客${1000 + Math.floor(Math.random() * 9000)}`;

/** 商品數量 0–99。0 就是沒買。 */
const clampGoodsQty = (raw: unknown): number => {
	const n = Math.floor(Number(raw));
	return Number.isFinite(n) ? Math.min(MAX_QUANTITY, Math.max(0, n)) : 0;
};

/** 搜尋用：去空白、轉小寫 */
const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();

/** 店員輸入的數量轉成 1–99 的整數；空白或亂打都退回 1。 */
const clampQuantity = (raw: unknown): number => {
	const n = Math.floor(Number(raw));
	return Number.isFinite(n) ? Math.min(MAX_QUANTITY, Math.max(1, n)) : 1;
};

interface AlertAction {
	label: string;
	primary?: boolean;
	run?: () => void;
}

type ScanInto = { kind: 'carrier' } | { kind: 'isbn'; rowId: number };

const money = (n: number) => `NT$ ${n.toLocaleString('en-US')}`;

/**
 * 有送購物金時，自動寫進備註的那一段，例如「贈 300 元購書金編號」。
 * 購書金的編號由店長之後在試算表裡接在「編號」後面補上，所以這段一定放在備註的
 * **最後面**——店員自己寫的備註在前、用「；」隔開，店長點進格子直接在結尾打編號就好。
 */
const creditNote = (credit: number) => (credit > 0 ? `贈 ${credit} 元購書金編號` : '');

/** 備註：店員寫的 → 購書金。購書金永遠最後，店長接著補編號。 */
/**
 * 備註：店員寫的 → 結帳：名字 → 購書金。真正寫進試算表的由 Apps Script 依同樣順序組
 * （結帳人它自己依密碼查），這裡組只是為了寫入前後在畫面與截圖上顯示。
 */
const composeNote = (typed: string, cashier: string, credit: string) =>
	[typed.trim(), cashier && `結帳：${cashier}`, credit].filter(Boolean).join('；');

class CheckoutApp {
	private scanner = new ScannerService();
	private catalog = new Catalog();
	private goods = new GoodsCatalog();

	private rows: BookRow[] = [];
	/** 商品表上的品項買了幾個，品號 → 數量。0 或沒有 key 都是沒買 */
	private goodsQty = new Map<string, number>();
	private customGoods: CustomGoods[] = [];
	private nextCustomId = 1;
	private goodsQuery = '';
	private nextRowId = 1;
	private scanInto: ScanInto | null = null;

	/** 每本書的封面照，以 BookRow.id 為 key。只在記憶體裡，開始下一單就清掉。 */
	private photos = new Map<number, CoverPhoto>();
	/** clearPhotos 時加一，讓還在做縮圖的上一單照片知道自己該丟掉 */
	private photoGeneration = 0;
	/** 正在幫哪一本拍（共用一個 file input，所以要記住是誰按的） */
	private photoFor: number | null = null;
	/**
	 * 送出中。按下確認送出後要先等分享選單（存封面）才開始寫入，那段時間送出鍵還沒
	 * 停用，連點會變成兩次寫入試算表——同一單記兩筆。用旗標擋，不靠按鈕狀態：
	 * saveAllPhotos 結束時會重畫明細，把按鈕狀態重設回來。
	 */
	private submitting = false;
	/**
	 * 店員已經被提醒過漏拍封面、選擇照樣送出。不用 confirm() 對話框問：對話框停留
	 * 超過 iOS 的手勢時限（約一秒），接著要叫的分享選單（存封面）就會被拒絕。
	 * 改成第一次按送出時只提醒，再按一次才送——第二次是新的點擊，分享選單照常能叫。
	 */
	private missingPhotosAcknowledged = false;
	/**
	 * 寫入失敗或無法確認時畫好的結帳資料圖。先畫好放著，按鈕按下去才能立刻叫分享選單
	 * ——在點擊裡才開始畫，等待畫圖的時間可能讓 iOS 判定手勢過期。
	 */
	private receipt: { file: File; url: string; saved: boolean } | null = null;
	/**
	 * 這一單的預設顧客名，「顧客」加 4 位隨機數字。每單換一個。
	 * 購買人姓名欄先填這個；填了發票載具就改用載具號碼（店主 2026-12-15 要求）。
	 */
	private defaultCustomer = randomCustomerName();
	/** 姓名欄裡現在這個值是不是自動填的。店員自己改過就是 false，之後不再覆蓋 */
	private nameIsAuto = true;

	constructor() {
		this.bindEvents();
		this.fillPaymentOptions();
		this.addRow();
		this.loadCatalog();
		this.renderLoginChip();
		// 還沒登入就直接跳出登入畫面
		if (!isLoggedIn()) this.openLogin();
	}

	private fillPaymentOptions(): void {
		const select = document.getElementById('input-payment') as HTMLSelectElement | null;
		if (!select) return;
		for (const option of PAYMENT_OPTIONS) {
			select.add(new Option(option, option));
		}
	}

	// ======================== 書目 ========================

	private async loadCatalog(): Promise<void> {
		const status = document.getElementById('catalog-status');
		// 書目和商品表各自載入，一邊壞掉不拖累另一邊
		const [books, goods] = await Promise.allSettled([this.catalog.load(), this.goods.load()]);
		if (books.status === 'rejected') {
			console.error(books.reason);
			UIUtils.showToast('書目載入失敗，無法查詢定價', 5000);
		}
		if (goods.status === 'rejected') {
			console.error(goods.reason);
			UIUtils.showToast('商品表載入失敗，商品只能手動輸入', 5000);
		}
		if (status) {
			status.textContent = [
				books.status === 'fulfilled' ? `書目 ${this.catalog.size} 筆` : '書目載入失敗',
				goods.status === 'fulfilled' ? `商品 ${this.goods.size} 項` : '商品表載入失敗'
			].join('・') + (books.status === 'fulfilled' && goods.status === 'fulfilled' ? '・已更新' : '，請檢查網路後重新整理');
		}
		this.renderGoods();
	}

	// ======================== 表單 ========================

	private addRow(): void {
		this.rows.push({ id: this.nextRowId++, isbn: '', title: '', candidates: null, selected: null, quantity: 1 });
		this.renderRows();
	}

	private removeRow(id: number): void {
		// 至少留一列，否則畫面會整個空掉、沒有東西可以填
		if (this.rows.length === 1) {
			this.rows[0].isbn = '';
			this.rows[0].title = '';
		} else {
			this.rows = this.rows.filter(r => r.id !== id);
		}
		this.renderRows();
	}

	private renderRows(): void {
		const container = document.getElementById('book-rows');
		const count = document.getElementById('book-count');
		if (!container) return;

		if (count) count.textContent = `${this.rows.length} 本`;

		container.innerHTML = this.rows.map((row, i) => `
			<div class="book-row" data-id="${row.id}">
				<div class="book-row-head">
					<span class="book-row-no">${i + 1}</span>
					<button class="book-row-remove" data-remove="${row.id}" aria-label="移除第 ${i + 1} 本">✕</button>
				</div>
				<div class="field-with-btn">
					<input type="text" class="input-text" data-field="isbn" data-id="${row.id}"
						inputmode="numeric" autocomplete="off" placeholder="ISBN"
						value="${UIUtils.escapeAttr(row.isbn)}">
					<button class="btn-scan" data-scan="${row.id}" aria-label="掃描第 ${i + 1} 本的 ISBN">📷</button>
				</div>
				<input type="text" class="input-text" data-field="title" data-id="${row.id}"
					autocomplete="off" placeholder="書名（可只填部分）"
					value="${UIUtils.escapeAttr(row.title)}">
			</div>
		`).join('');

		container.querySelectorAll<HTMLInputElement>('input[data-field]').forEach(input => {
			input.addEventListener('input', () => {
				const row = this.rows.find(r => r.id === Number(input.dataset.id));
				if (!row) return;
				if (input.dataset.field === 'isbn') row.isbn = input.value;
				else row.title = input.value;
			});
		});

		container.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach(btn => {
			btn.addEventListener('click', () => this.removeRow(Number(btn.dataset.remove)));
		});

		container.querySelectorAll<HTMLButtonElement>('[data-scan]').forEach(btn => {
			btn.addEventListener('click', () => {
				this.openScanner({ kind: 'isbn', rowId: Number(btn.dataset.scan) });
			});
		});
	}

	/**
	 * 跳出提醒視窗。警語原本是頁面裡的紅字，店員常常沒看到（店主要求改成跳出來）。
	 * 不用 alert()／confirm()：系統對話框開著的時間算進 iOS 的手勢時限，之後要叫的
	 * 分享選單（存封面）會被拒絕。這裡每個按鈕都是新的點擊，可以接著叫分享選單。
	 */
	private showAlert(message: string, actions: AlertAction[] = [{ label: '知道了', primary: true }], title = '提醒'): void {
		const titleEl = document.getElementById('alert-title');
		const messageEl = document.getElementById('alert-message');
		const box = document.getElementById('alert-actions');
		if (!titleEl || !messageEl || !box) return;
		titleEl.textContent = title;
		messageEl.textContent = message;
		box.innerHTML = '';
		for (const action of actions) {
			const btn = document.createElement('button');
			btn.type = 'button';
			btn.className = `btn ${action.primary ? 'btn-primary' : 'btn-secondary'}`;
			btn.textContent = action.label;
			btn.addEventListener('click', () => {
				UIUtils.hideModal('modal-alert');
				action.run?.();
			});
			box.appendChild(btn);
		}
		UIUtils.showModal('modal-alert');
		(box.querySelector('.btn-primary') as HTMLButtonElement | null)?.focus();
	}

	// ======================== 查詢 ========================

	private handleLookup(): void {
		// 購買人資訊改到確認畫面、看完書與金額之後才填，這裡只檢查書。
		// 兩欄都空的列當成沒填，直接略過，不要因此擋住整單
		// 一本都沒填也可以往下走：這一單可能只買商品（店主確認）
		const filled = this.rows.filter(r => r.isbn.trim() !== '' || r.title.trim() !== '');

		if (filled.length > 0 && !this.catalog.isLoaded) {
			this.showAlert('書目還沒載入完成，請稍候再試。');
			return;
		}

		for (const row of filled) {
			row.candidates = this.catalog.find(row.isbn, row.title);
			// 只有一本候選就先選好，店員不必多點一次
			row.selected = row.candidates.length === 1 ? 0 : null;
			// 查不到就改成手動填。回去修改再查一次時，保留已經填過的定價等資料
			row.manual = row.candidates.length === 0
				? (row.manual ?? { isbn: row.isbn.trim(), title: row.title.trim(), price: '', used: false })
				: undefined;
		}

		this.rows = filled;
		this.renderGoods();
		this.renderCustomGoods();
		this.switchView('view-goods');
	}

	/** 從商品回到填書。書全部沒填時 rows 是空的，補一列空白的讓店員有地方打字。 */
	private backToForm(): void {
		if (this.rows.length === 0) this.addRow();
		else this.renderRows();
		this.switchView('view-form');
	}

	// ======================== 其他商品 ========================

	/** 已選的商品（數量 > 0 的表上品項，加上填完整的手打商品），用來算錢、寫入。 */
	private goodsLines(): OrderLine[] {
		const lines: OrderLine[] = [];
		for (const item of this.goods.all) {
			const quantity = this.goodsQty.get(item.code) ?? 0;
			if (quantity > 0) lines.push({ book: goodsBook(item), quantity });
		}
		for (const c of this.customGoods) {
			const book = customGoodsBook(c);
			if (book) lines.push({ book, quantity: c.quantity });
		}
		return lines;
	}

	private renderGoods(): void {
		const list = document.getElementById('goods-list');
		if (!list) return;

		if (!this.goods.isLoaded) {
			list.innerHTML = `<p class="review-note">商品表載入中…（載入失敗的話，用下面「表上沒有的商品」手動加）</p>`;
			this.renderGoodsSummary();
			return;
		}

		const q = norm(this.goodsQuery);
		const shown = this.goods.all.filter(g => !q || norm(g.name).includes(q) || norm(g.code).includes(q));
		if (shown.length === 0) {
			list.innerHTML = `<p class="review-note">找不到「${UIUtils.escapeHtml(this.goodsQuery)}」。表上沒有的話，用下面「表上沒有的商品」手動加。</p>`;
			this.renderGoodsSummary();
			return;
		}

		const categories = [...new Set(shown.map(g => g.category))];
		list.innerHTML = categories.map(cat => `
			<div class="books-head"><span class="eyebrow">${UIUtils.escapeHtml(cat)}</span></div>
			${shown.filter(g => g.category === cat).map(g => {
				const qty = this.goodsQty.get(g.code) ?? 0;
				return `
					<div class="goods-item${qty > 0 ? ' goods-item--on' : ''}">
						<span class="goods-main">
							<span class="goods-name">${UIUtils.escapeHtml(g.name)}</span>
							<span class="goods-meta">${UIUtils.escapeHtml(g.code)}・${money(g.price)}</span>
						</span>
						<span class="qty">
							<button class="qty-btn" data-goods-step="-1" data-code="${UIUtils.escapeAttr(g.code)}" aria-label="${UIUtils.escapeAttr(g.name)} 減一" ${qty <= 0 ? 'disabled' : ''}>−</button>
							<input type="number" class="qty-input" data-goods-qty="${UIUtils.escapeAttr(g.code)}" value="${qty}"
								min="0" max="${MAX_QUANTITY}" inputmode="numeric" aria-label="${UIUtils.escapeAttr(g.name)} 數量">
							<button class="qty-btn" data-goods-step="1" data-code="${UIUtils.escapeAttr(g.code)}" aria-label="${UIUtils.escapeAttr(g.name)} 加一" ${qty >= MAX_QUANTITY ? 'disabled' : ''}>＋</button>
						</span>
					</div>`;
			}).join('')}`).join('');

		list.querySelectorAll<HTMLButtonElement>('[data-goods-step]').forEach(btn => {
			btn.addEventListener('click', () => {
				const code = btn.dataset.code ?? '';
				this.goodsQty.set(code, clampGoodsQty((this.goodsQty.get(code) ?? 0) + Number(btn.dataset.goodsStep)));
				this.renderGoods();
			});
		});
		list.querySelectorAll<HTMLInputElement>('input[data-goods-qty]').forEach(input => {
			const code = input.dataset.goodsQty ?? '';
			// 打字時只更新小計、不重畫，游標才不會跳走；離開欄位再整理成 0–99
			input.addEventListener('input', () => {
				if (input.value.trim() === '') return;
				this.goodsQty.set(code, clampGoodsQty(input.value));
				this.renderGoodsSummary();
			});
			input.addEventListener('change', () => {
				this.goodsQty.set(code, clampGoodsQty(input.value));
				this.renderGoods();
			});
		});

		this.renderGoodsSummary();
	}

	private addCustomGoods(): void {
		this.customGoods.push({ id: this.nextCustomId++, name: '', price: '', quantity: 1 });
		this.renderCustomGoods();
		const last = this.customGoods[this.customGoods.length - 1];
		(document.querySelector(`input[data-custom="name"][data-cid="${last.id}"]`) as HTMLInputElement | null)?.focus();
	}

	private renderCustomGoods(): void {
		const box = document.getElementById('custom-goods');
		if (!box) return;

		box.innerHTML = this.customGoods.map((c, i) => `
			<div class="book-row">
				<div class="book-row-head">
					<span class="book-row-no">${i + 1}</span>
					<button class="book-row-remove" data-custom-remove="${c.id}" aria-label="移除第 ${i + 1} 項">✕</button>
				</div>
				<div class="manual-grid">
					<label class="field manual-wide">
						<span class="field-label">品名 ＊</span>
						<input type="text" class="input-text" data-custom="name" data-cid="${c.id}"
							value="${UIUtils.escapeAttr(c.name)}" required autocomplete="off">
					</label>
					<label class="field">
						<span class="field-label">售價 ＊</span>
						<input type="number" class="input-text" data-custom="price" data-cid="${c.id}"
							value="${UIUtils.escapeAttr(c.price)}" required min="1" max="${MAX_MANUAL_PRICE}" step="1"
							inputmode="numeric" placeholder="NT$">
					</label>
					<div class="field">
						<span class="field-label">數量</span>
						<span class="qty">
							<button class="qty-btn" data-custom-step="-1" data-cid="${c.id}" aria-label="減一" ${c.quantity <= 1 ? 'disabled' : ''}>−</button>
							<input type="number" class="qty-input" data-custom="quantity" data-cid="${c.id}" value="${c.quantity}"
								min="1" max="${MAX_QUANTITY}" inputmode="numeric" aria-label="第 ${i + 1} 項的數量">
							<button class="qty-btn" data-custom-step="1" data-cid="${c.id}" aria-label="加一" ${c.quantity >= MAX_QUANTITY ? 'disabled' : ''}>＋</button>
						</span>
					</div>
				</div>
			</div>`).join('');

		box.querySelectorAll<HTMLInputElement>('input[data-custom]').forEach(input => {
			const c = this.customGoods.find(x => x.id === Number(input.dataset.cid));
			if (!c) return;
			const field = input.dataset.custom;
			input.addEventListener('input', () => {
				if (field === 'name') c.name = input.value;
				else if (field === 'price') c.price = input.value;
				else if (input.value.trim() !== '') c.quantity = clampQuantity(input.value);
				this.renderGoodsSummary();
			});
			if (field === 'quantity') {
				input.addEventListener('change', () => {
					c.quantity = clampQuantity(input.value);
					this.renderCustomGoods();
				});
			}
		});
		box.querySelectorAll<HTMLButtonElement>('[data-custom-step]').forEach(btn => {
			btn.addEventListener('click', () => {
				const c = this.customGoods.find(x => x.id === Number(btn.dataset.cid));
				if (!c) return;
				c.quantity = clampQuantity(c.quantity + Number(btn.dataset.customStep));
				this.renderCustomGoods();
			});
		});
		box.querySelectorAll<HTMLButtonElement>('[data-custom-remove]').forEach(btn => {
			btn.addEventListener('click', () => {
				this.customGoods = this.customGoods.filter(x => x.id !== Number(btn.dataset.customRemove));
				this.renderCustomGoods();
			});
		});

		this.renderGoodsSummary();
	}

	private renderGoodsSummary(): void {
		const box = document.getElementById('goods-summary');
		if (!box) return;
		const lines = this.goodsLines();
		const count = lines.reduce((n, l) => n + l.quantity, 0);
		const subtotal = lines.reduce((n, l) => n + l.book.price * l.quantity, 0);
		const incomplete = this.customGoods.filter(c => !isBlankCustom(c) && !customGoodsBook(c)).length;
		box.innerHTML = `
			<div class="total-line total-line--main"><span>已選商品 ${count} 件</span><span>${money(subtotal)}</span></div>
			${incomplete > 0 ? `<p class="credit-hint credit-hint--warn">有 ${incomplete} 項手動商品還沒填完（品名、售價都要填）</p>` : ''}`;
	}

	/** 商品選完，進確認明細。 */
	private goToReview(): void {
		// 品名、售價都空的手動列當成沒填，直接拿掉；填一半的要擋下來
		this.customGoods = this.customGoods.filter(c => !isBlankCustom(c));
		this.renderCustomGoods();
		const incomplete = this.customGoods.filter(c => !customGoodsBook(c)).length;
		const message = incomplete > 0
			? `有 ${incomplete} 項手動商品還沒填完，品名和售價都要填（不要的話按 ✕ 移除）。`
			: this.rows.length === 0 && this.goodsLines().length === 0
				? '這一單沒有書也沒有商品。要加書請按「上一步：書」。'
				: '';
		if (message) {
			this.showAlert(message);
			return;
		}

		this.missingPhotosAcknowledged = false;
		this.syncDefaultName();
		this.renderReview();
		this.switchView('view-review');
	}

	/**
	 * 姓名欄還是自動值（或空著）時，依載具重算：有載具用載具，沒有用「顧客＋隨機數字」。
	 * 店員自己打過姓名就不動。
	 */
	private syncDefaultName(): void {
		const nameInput = document.getElementById('input-name') as HTMLInputElement | null;
		const carrier = (document.getElementById('input-carrier') as HTMLInputElement | null)?.value.trim() ?? '';
		if (!nameInput) return;
		if (nameInput.value.trim() === '') this.nameIsAuto = true;
		if (!this.nameIsAuto) return;
		nameInput.value = carrier || this.defaultCustomer;
	}

	/**
	 * 載具裡有 0 或 O 時，在欄位下面逐字列出來，標明哪個是數字、哪個是英文字母。
	 * 兩個字在多數字型裡幾乎一樣，打錯了發票就開不到這個載具。
	 */
	private renderCarrierReadout(): void {
		const box = document.getElementById('carrier-readout');
		const value = (document.getElementById('input-carrier') as HTMLInputElement | null)?.value.trim() ?? '';
		if (!box) return;
		if (!/[0O]/.test(value)) {
			box.classList.add('hidden');
			box.innerHTML = '';
			return;
		}
		box.innerHTML = [...value].map(ch => {
			const kind = ch === '0' ? 'zero' : ch === 'O' ? 'oh' : '';
			const note = ch === '0' ? '數字' : ch === 'O' ? '字母' : '';
			return `<span class="ch mono${kind ? ` ch--${kind}` : ''}"><b>${UIUtils.escapeHtml(ch)}</b><small>${note || '&nbsp;'}</small></span>`;
		}).join('');
		box.classList.remove('hidden');
	}

	// ======================== 確認 ========================

	/** 目前已選定的書，用來算錢。 */
	private selectedLines(): OrderLine[] {
		const books = this.rows
			.map(r => ({ book: this.rowBook(r), quantity: r.quantity }))
			.filter((l): l is OrderLine => l.book !== null);
		return [...books, ...this.goodsLines()];
	}

	/** 這一列要賣的書：查到的選中那本，或店長手動填完整的資料。 */
	private rowBook(r: BookRow): CatalogBook | null {
		if (r.manual) return manualBook(r.manual);
		return r.candidates && r.selected !== null ? r.candidates[r.selected] : null;
	}

	private renderReview(): void {
		const list = document.getElementById('review-list');
		if (!list) return;

		list.innerHTML = this.rows.map((row, i) => {
			const typed = [row.isbn.trim(), row.title.trim()].filter(Boolean).join('　');

			if (row.manual) {
				const m = row.manual;
				const needsId = !m.title.trim() && !m.isbn.trim();
				return `
					<div class="review-item review-item--manual">
						<span class="review-no">${i + 1}</span>
						<div class="review-body">
							<p class="review-typed">${UIUtils.escapeHtml(typed)}</p>
							<p class="review-note review-note--warn">書目裡查不到（可能還沒入庫），請手動填寫</p>
							<div class="manual-grid">
								<p class="field-hint manual-wide">書名、ISBN 至少填一個</p>
								<label class="field manual-wide">
									<span class="field-label">書名</span>
									<input type="text" class="input-text" data-manual="title" data-row="${row.id}"
										value="${UIUtils.escapeAttr(m.title)}" ${needsId ? 'required' : ''} autocomplete="off"
										placeholder="${m.isbn.trim() ? '可留空，店長之後補' : ''}">
								</label>
								<label class="field manual-wide">
									<span class="field-label">ISBN</span>
									<input type="text" class="input-text" data-manual="isbn" data-row="${row.id}"
										value="${UIUtils.escapeAttr(m.isbn)}" ${needsId ? 'required' : ''} inputmode="numeric" autocomplete="off"
										placeholder="${m.title.trim() ? '可留空，店長之後補' : ''}">
								</label>
								<label class="field">
									<span class="field-label">定價 ＊</span>
									<input type="number" class="input-text" data-manual="price" data-row="${row.id}"
										value="${UIUtils.escapeAttr(m.price)}" required min="1" max="${MAX_MANUAL_PRICE}" step="1"
										inputmode="numeric" placeholder="NT$">
								</label>
								<div class="field">
									<span class="field-label">新舊</span>
									<div class="seg">
										<label class="seg-opt"><input type="radio" name="cond-${row.id}" value="new" data-manual="used" data-row="${row.id}" ${m.used ? '' : 'checked'}><span>新書</span></label>
										<label class="seg-opt"><input type="radio" name="cond-${row.id}" value="used" data-manual="used" data-row="${row.id}" ${m.used ? 'checked' : ''}><span>舊書</span></label>
									</div>
								</div>
							</div>
							${this.qtyBlock(row, i)}
							${this.photoBlock(row)}
						</div>
					</div>`;
			}

			if (!row.candidates || row.candidates.length === 0) return '';

			const needsPick = row.candidates.length > 1 && row.selected === null;

			const options = row.candidates.map((book, ci) => `
				<label class="candidate${row.selected === ci ? ' candidate--on' : ''}">
					<input type="radio" name="row-${row.id}" value="${ci}" data-pick="${row.id}"
						${row.selected === ci ? 'checked' : ''}>
					<span class="candidate-main">
						<span class="candidate-title">${UIUtils.escapeHtml(book.title)}</span>
						<span class="candidate-meta">${UIUtils.escapeHtml(book.author || '—')}　${UIUtils.escapeHtml(book.isbn)}</span>
					</span>
					<span class="candidate-side">
						<span class="tag${book.isUsed ? ' tag--used' : ''}">${UIUtils.escapeHtml(book.condition || '未註記')}</span>
						<span class="candidate-price">${money(book.price)}</span>
					</span>
				</label>`).join('');

			return `
				<div class="review-item">
					<span class="review-no">${i + 1}</span>
					<div class="review-body">
						<p class="review-typed">${UIUtils.escapeHtml(typed)}</p>
						${row.candidates.length > 1
							? `<p class="review-note${needsPick ? ' review-note--warn' : ''}">找到 ${row.candidates.length} 本相符，請選一本${needsPick ? '（尚未選擇）' : ''}</p>`
							: ''}
						<div class="candidates">${options}</div>
						${this.qtyBlock(row, i)}
						${this.photoBlock(row)}
					</div>
				</div>`;
		}).join('') + this.goodsReviewCard();

		list.querySelectorAll<HTMLButtonElement>('[data-photo]').forEach(btn => {
			btn.addEventListener('click', () => this.takePhoto(Number(btn.dataset.photo)));
		});

		list.querySelectorAll<HTMLInputElement>('input[data-manual]').forEach(input => {
			const row = this.rows.find(r => r.id === Number(input.dataset.row));
			if (!row?.manual) return;
			const m = row.manual;
			const field = input.dataset.manual;
			const update = () => {
				if (field === 'used') {
					if (input.checked) m.used = input.value === 'used';
				} else if (field === 'title' || field === 'isbn' || field === 'price') {
					m[field] = input.value;
				}
				if (field === 'title' || field === 'isbn') {
					// 兩個都空才標紅框；填了其中一個，兩個的紅框一起消失
					const needsId = !m.title.trim() && !m.isbn.trim();
					list.querySelectorAll<HTMLInputElement>(`input[data-row="${row.id}"][data-manual="title"], input[data-row="${row.id}"][data-manual="isbn"]`)
						.forEach(el => { el.required = needsId; });
				}
				this.renderTotals();
			};
			input.addEventListener(field === 'used' ? 'change' : 'input', update);
		});

		list.querySelectorAll<HTMLButtonElement>('[data-qty-step]').forEach(btn => {
			btn.addEventListener('click', () => {
				const row = this.rows.find(r => r.id === Number(btn.dataset.row));
				if (!row) return;
				row.quantity = clampQuantity(row.quantity + Number(btn.dataset.qtyStep));
				this.renderReview();
			});
		});
		list.querySelectorAll<HTMLInputElement>('input[data-qty]').forEach(input => {
			const row = this.rows.find(r => r.id === Number(input.dataset.qty));
			if (!row) return;
			// 打字時只更新金額、不重畫明細，不然游標會跳走；離開欄位時再把值整理成 1–99
			input.addEventListener('input', () => {
				if (input.value.trim() === '') return;
				row.quantity = clampQuantity(input.value);
				this.renderTotals();
			});
			input.addEventListener('change', () => {
				row.quantity = clampQuantity(input.value);
				this.renderReview();
			});
		});
		list.querySelectorAll<HTMLInputElement>('input[data-pick]').forEach(input => {
			input.addEventListener('change', () => {
				const row = this.rows.find(r => r.id === Number(input.dataset.pick));
				if (!row) return;
				row.selected = Number(input.value);
				this.renderReview();
			});
		});

		this.renderTotals();
	}

	/** 確認畫面上的商品清單，只顯示不編輯；要改就回上一步。 */
	private goodsReviewCard(): string {
		const lines = this.goodsLines();
		if (lines.length === 0) return '';
		return `
			<div class="review-item review-item--goods">
				<span class="review-no">＋</span>
				<div class="review-body">
					<p class="review-typed">其他商品（要修改請按「上一步：商品」）</p>
					<ul class="result-books">
						${lines.map(({ book: b, quantity }) => `
							<li>
								<span class="result-book-title">${UIUtils.escapeHtml(b.title)}${quantity > 1 ? ` <b class="result-qty">×${quantity}</b>` : ''}</span>
								<span class="tag">${UIUtils.escapeHtml(b.condition)}</span>
								<span class="result-book-price">${money(b.price * quantity)}</span>
							</li>`).join('')}
					</ul>
				</div>
			</div>`;
	}

	private qtyBlock(row: BookRow, i: number): string {
		return `
			<div class="qty">
				<span class="qty-label">數量</span>
				<button class="qty-btn" data-qty-step="-1" data-row="${row.id}" aria-label="減一本" ${row.quantity <= 1 ? 'disabled' : ''}>−</button>
				<input type="number" class="qty-input" data-qty="${row.id}" value="${row.quantity}"
					min="1" max="${MAX_QUANTITY}" inputmode="numeric" aria-label="第 ${i + 1} 本的數量">
				<button class="qty-btn" data-qty-step="1" data-row="${row.id}" aria-label="加一本" ${row.quantity >= MAX_QUANTITY ? 'disabled' : ''}>＋</button>
			</div>`;
	}

	private renderTotals(): void {
		const box = document.getElementById('totals');
		if (!box) return;

		const lines = this.selectedLines();
		const t = calculateTotals(lines);

		const pending = this.rows.filter(r => !r.manual && r.candidates && r.candidates.length > 1 && r.selected === null).length;
		const incomplete = this.rows.filter(r => r.manual && !manualBook(r.manual)).length;

		box.innerHTML = `
			<div class="total-line"><span>新書小計</span><span>${money(t.newSubtotal)}</span></div>
			<div class="total-line"><span>舊書小計</span><span>${money(t.usedSubtotal)}</span></div>
			${t.goodsSubtotal > 0 ? `<div class="total-line"><span>其他商品小計</span><span>${money(t.goodsSubtotal)}</span></div>` : ''}
			<div class="total-line total-line--main"><span>應付總額</span><span>${money(t.total)}</span></div>
			<div class="credit">
				<span class="credit-label">贈送購物金</span>
				<span class="credit-value" id="credit-value">${money(t.credit)}</span>
			</div>
			${t.toNextTier
				? `<p class="credit-hint">舊書再買 ${money(t.toNextTier.needed)} 可拿 ${money(t.toNextTier.credit)} 購物金</p>`
				: (t.credit > 0 ? `<p class="credit-hint">已達最高級距</p>` : '')}
			${incomplete > 0 ? `<p class="credit-hint credit-hint--warn">有 ${incomplete} 本手動資料還沒填完，未計入</p>` : ''}`;

		const hint = document.getElementById('note-auto');
		if (hint) {
			const parts: string[] = [];
			if (getCashier()) parts.push(`備註會加上「結帳：${getCashier()}」`);
			if (t.credit > 0) parts.push(`最後加上「${creditNote(t.credit)}」和自動產生的編號`);
			hint.textContent = parts.length ? `送出時自動處理：${parts.join('；')}` : '';
			hint.classList.toggle('hidden', parts.length === 0);
		}

		// 有拍封面時，按鈕直接寫明「送出並存」：按一次就會先存照片再送單
		const photosToSave = this.unsavedPhotoCount();
		const save = photosToSave > 0 ? `並存 ${photosToSave} 張封面` : '';
		const warned = this.missingPhotosAcknowledged && this.rowsMissingPhoto().length > 0;
		const label = pending > 0
			? `還有 ${pending} 本未選擇`
			: incomplete > 0 ? `還有 ${incomplete} 本資料未填完`
			: warned ? `仍要送出${save}` : save ? `送出${save}` : '確認送出';
		// 頁首、頁尾各一顆送出鍵，狀態要一致
		this.submitButtons().forEach(submit => {
			submit.disabled = pending > 0 || incomplete > 0 || lines.length === 0;
			submit.textContent = label;
		});
	}

	private submitButtons(): HTMLButtonElement[] {
		return Array.from(document.querySelectorAll<HTMLButtonElement>('[data-nav="submit"]'));
	}

	// ======================== 送出 ========================

	private async handleSubmit(): Promise<void> {
		const lines = this.selectedLines();
		if (lines.length === 0) return;

		const name = (document.getElementById('input-name') as HTMLInputElement)?.value.trim() ?? '';
		const payment = (document.getElementById('input-payment') as HTMLSelectElement)?.value ?? '';
		const missing = [!name && '購買人姓名', !payment && '付款方式'].filter(Boolean);
		if (missing.length > 0) {
			const field = document.getElementById(!name ? 'input-name' : 'input-payment');
			// 在「知道了」的點擊裡 focus，iPhone 才會叫出鍵盤／選單
			this.showAlert(`請填寫${missing.join('、')}。`, [{ label: '知道了', primary: true, run: () => {
				field?.scrollIntoView({ block: 'center' });
				field?.focus();
			} }]);
			return;
		}

		const noPhoto = this.rowsMissingPhoto();
		if (noPhoto.length > 0 && !this.missingPhotosAcknowledged) {
			// 「仍要送出」是新的點擊，接著叫分享選單存其他封面不會被 iOS 擋
			this.showAlert(`第 ${noPhoto.join('、')} 本還沒拍封面。`, [
				{ label: '回去拍', run: () => {
					document.querySelector(`[data-photo="${this.rowsMissingPhotoIds()[0]}"]`)?.scrollIntoView({ block: 'center' });
				} },
				{ label: '仍要送出', primary: true, run: () => {
					this.missingPhotosAcknowledged = true;
					this.handleSubmit();
				} }
			]);
			return;
		}

		const order: OrderInfo = {
			name,
			carrier: (document.getElementById('input-carrier') as HTMLInputElement)?.value.trim() ?? '',
			payment: payment as PaymentMethod,
			note: (document.getElementById('input-note') as HTMLTextAreaElement)?.value.trim() ?? '',
			credit: calculateTotals(lines).credit,
			creditNote: creditNote(calculateTotals(lines).credit)
		};

		if (this.submitting) return;
		this.submitting = true;
		try {
			await this.submitOrderFlow(lines, order);
		} finally {
			this.submitting = false;
		}
	}

	private async submitOrderFlow(lines: OrderLine[], order: OrderInfo): Promise<void> {
		// 先把這一單的封面一次存進相簿，再送出。順序不能反：分享選單只能在點擊後馬上叫，
		// 等完寫入試算表的網路請求，iOS 就不讓叫了。取消或失敗都照樣送單，完成頁可以補存。
		await this.saveAllPhotos();

		const totals = calculateTotals(lines);
		const credit = totals.credit;
		// 手動輸入的書跟其他書一樣沿用整單的備註，不另外標記（店主 2026-12-15 要求拿掉「進貨無此書」）。
		// 商品也一樣一項一列：F 欄寫品號（手打的沒有就空著），G 欄寫品名
		const items: OrderItem[] = lines.map(({ book, quantity }) => ({
			isbn: book.isbn,
			title: book.title,
			price: book.price,
			quantity
		}));

		this.submitButtons().forEach(submit => {
			submit.disabled = true;
			submit.textContent = '寫入中…';
		});

		const url = getWebAppUrl();
		const secret = getSecret();
		const outcome: SubmitOutcome = url && secret
			? await submitOrder(url, secret, order, items)
			: { status: 'error', message: '這台手機還沒登入，這一單沒有寫進試算表。請按右上角 ⚙️ 登入。' };

		this.renderResult(order, lines, totals, outcome);
		this.switchView('view-result');

		this.submitButtons().forEach(submit => {
			submit.disabled = false;
			submit.textContent = '確認送出';
		});
	}

	private renderResult(
		order: OrderInfo,
		lines: OrderLine[],
		totals: OrderTotals,
		outcome: SubmitOutcome
	): void {
		const title = document.getElementById('result-title');
		const body = document.getElementById('result-body');
		if (!body) return;

		const banner =
			outcome.status === 'ok'
				? `<div class="banner banner--ok" id="write-banner">已寫入試算表第 ${outcome.rows.join('、')} 列</div>${outcome.warnings.length ? `<div class="banner banner--warn" id="write-warning">${outcome.warnings.map(w => UIUtils.escapeHtml(w)).join('<br>')}</div>` : ''}`
				: outcome.status === 'unconfirmed'
					? `<div class="banner banner--warn" id="write-banner">單已送出，但瀏覽器讀不到回應，<b>無法確認是否寫入</b>。請到試算表確認後再關閉這一頁。</div>`
					: `<div class="banner banner--err" id="write-banner">沒有寫入試算表：${UIUtils.escapeHtml(outcome.message)}</div>`;

		if (title) title.textContent = outcome.status === 'ok' ? '結帳完成' : '結帳完成（請確認寫入）';

		// 寫入成功就顯示 Apps Script 實際寫的備註；否則照同樣規則在這裡組，給人照著補
		const note = outcome.status === 'ok' && outcome.note
			? outcome.note
			: composeNote(order.note, getCashier(), order.creditNote);

		body.innerHTML = `
			${banner}
			<div class="result-meta">
				${outcome.status === 'ok' ? `
					<div><span>購買日期</span><b id="result-date">${UIUtils.escapeHtml(outcome.date)}</b></div>` : ''}
				<div><span>購買人</span><b${order.name === order.carrier ? ' class="mono"' : ''}>${UIUtils.escapeHtml(order.name)}</b></div>
				${order.carrier ? `<div><span>發票載具</span><b class="mono">${UIUtils.escapeHtml(order.carrier)}</b></div>` : ''}
				<div><span>付款方式</span><b>${UIUtils.escapeHtml(order.payment)}</b></div>
				${note ? `<div><span>備註</span><b id="result-note">${UIUtils.escapeHtml(note)}</b></div>` : ''}
			</div>
			<ul class="result-books">
				${lines.map(({ book: b, quantity }) => `
					<li>
						<span class="result-book-title">${UIUtils.escapeHtml(b.title || `${b.isGoods ? '品號' : 'ISBN'} ${b.isbn}`)}${quantity > 1 ? ` <b class="result-qty">×${quantity}</b>` : ''}</span>
						<span class="tag${b.isUsed ? ' tag--used' : ''}">${UIUtils.escapeHtml(b.condition || '未註記')}</span>
						<span class="result-book-price">${money(b.price * quantity)}</span>
					</li>`).join('')}
			</ul>
			<div class="totals">
				<div class="total-line total-line--main"><span>應付總額</span><span id="result-total">${money(totals.total)}</span></div>
				<div class="credit"><span class="credit-label">贈送購物金</span><span class="credit-value" id="result-credit">${money(totals.credit)}</span></div>
			</div>
			${totals.credit > 0 ? this.voucherBlock(totals.credit, outcome.status === 'ok' ? outcome.voucher : '') : ''}
			<div id="result-receipt"></div>
			<div id="result-photos"></div>`;
		this.renderResultPhotos();

		this.clearReceipt();
		if (outcome.status !== 'ok') {
			const reason = outcome.status === 'unconfirmed'
				? '單已送出，但讀不到回應，無法確認是否寫入。'
				: `沒有寫入試算表：${outcome.message}`;
			this.prepareReceipt({ ...order, note }, lines, totals, reason);
		}
	}

	/**
	 * 購書金編號，大字顯示：店員照著抄到實體購書金上（店主 2026-12-22）。
	 * 沒拿到編號（寫入失敗、舊版 Apps Script、流水號讀不到）就說清楚要店長補，不留空白讓人以為沒有。
	 */
	private voucherBlock(credit: number, voucher: string): string {
		return `
			<div class="voucher" id="result-voucher">
				<span class="voucher-label">購書金 ${money(credit)}・編號</span>
				${voucher
					? `<span class="voucher-number mono">${UIUtils.escapeHtml(voucher)}</span>`
					: `<span class="voucher-missing">沒有自動產生編號，請店長在試算表補上</span>`}
			</div>`;
	}

	// ======================== 寫入失敗時的結帳資料圖 ========================

	private async prepareReceipt(order: OrderInfo, lines: OrderLine[], totals: OrderTotals, reason: string): Promise<void> {
		const box = document.getElementById('result-receipt');
		if (box) box.innerHTML = `<div class="banner banner--warn">正在產生結帳資料截圖…</div>`;
		try {
			const file = await renderReceipt({ order, lines, totals, reason });
			this.receipt = { file, url: URL.createObjectURL(file), saved: false };
		} catch (error) {
			console.error(error);
			if (box) box.innerHTML = `<div class="banner banner--err">結帳資料截圖產生失敗，請直接用手機截圖這一頁。</div>`;
			return;
		}
		this.renderReceiptBox();
	}

	private renderReceiptBox(): void {
		const box = document.getElementById('result-receipt');
		if (!box || !this.receipt) return;
		const { url, saved } = this.receipt;
		box.innerHTML = `
			<div class="banner ${saved ? 'banner--ok' : 'banner--warn'}" id="receipt-status">
				${saved ? '✓ 結帳資料截圖已存。' : '這一單沒有確定寫進試算表。<b>先把結帳資料存成圖片</b>，之後照著補，資料才不會不見。'}
				（也可以長按下面的圖「加入照片」）
			</div>
			<img class="receipt-preview" id="receipt-preview" src="${url}" alt="這一單的結帳資料">
			<button id="btn-save-receipt" class="btn ${saved ? 'btn-secondary' : 'btn-primary'} btn-large">${saved ? '再存一次結帳資料截圖' : '📷 存結帳資料截圖'}</button>`;
		document.getElementById('btn-save-receipt')?.addEventListener('click', () => this.saveReceipt());
	}

	/** 必須由點擊直接呼叫，跟存封面一樣。 */
	private async saveReceipt(): Promise<void> {
		const receipt = this.receipt;
		if (!receipt) return;
		try {
			const outcome = await saveCoversToDevice([receipt.file]);
			if (outcome === 'cancelled') return;
			receipt.saved = true;
			if (outcome === 'downloaded') UIUtils.showToast('已下載結帳資料截圖', 2000);
		} catch (error) {
			console.error(error);
			UIUtils.showToast('沒有存成功，請長按圖片「加入照片」，或直接截圖這一頁', 4000);
		}
		this.renderReceiptBox();
	}

	private clearReceipt(): void {
		if (this.receipt) URL.revokeObjectURL(this.receipt.url);
		this.receipt = null;
		const box = document.getElementById('result-receipt');
		if (box) box.innerHTML = '';
	}

	private resetOrder(): void {
		const unsaved = this.unsavedPhotoCount();
		const receiptUnsaved = !!this.receipt && !this.receipt.saved;
		const warn = [
			receiptUnsaved ? '這一單沒有確定寫入，結帳資料截圖還沒存' : '',
			unsaved > 0 ? `有 ${unsaved} 張封面還沒存到相簿` : ''
		].filter(Boolean).join('；');
		if (warn && !confirm(`${warn}，開始下一單就會清掉。確定嗎？`)) return;
		this.clearPhotos();
		this.clearReceipt();
		this.missingPhotosAcknowledged = false;

		this.rows = [];
		this.nextRowId = 1;
		this.addRow();
		this.goodsQty.clear();
		this.customGoods = [];
		this.nextCustomId = 1;
		this.goodsQuery = '';
		(document.getElementById('goods-search') as HTMLInputElement).value = '';
		this.renderGoods();
		this.renderCustomGoods();
		(document.getElementById('input-name') as HTMLInputElement).value = '';
		this.defaultCustomer = randomCustomerName();
		this.nameIsAuto = true;
		(document.getElementById('input-carrier') as HTMLInputElement).value = '';
		this.renderCarrierReadout();
		(document.getElementById('input-payment') as HTMLSelectElement).value = '';
		(document.getElementById('input-note') as HTMLTextAreaElement).value = '';
		this.switchView('view-form');
		this.reloadIfOutdated();
	}

	// ======================== 自動更新 ========================

	/** 還沒開始打任何東西，重新載入不會弄丟資料。 */
	private isIdle(): boolean {
		const value = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value.trim() ?? '';
		return !!document.getElementById('view-form')?.classList.contains('active')
			&& !this.submitting && !this.scanInto && !this.receipt && this.photos.size === 0
			&& this.rows.every(r => !r.isbn.trim() && !r.title.trim())
			&& [...this.goodsQty.values()].every(n => n === 0)
			&& this.customGoods.every(isBlankCustom)
			&& this.nameIsAuto
			&& ['input-carrier', 'input-payment', 'input-note', 'input-password'].every(id => value(id) === '');
	}

	/**
	 * 線上有新版就重新載入，但只在這一單還是空的時候。店裡的手機常常好幾天不關分頁，
	 * 舊網頁配上新的 Apps Script 曾經讓購書金無聲漏掉（2026-12-25、26）。
	 * 版本看 bundle.js?v=…（部署時加的）；本機開發沒有 v，直接略過。
	 */
	private async reloadIfOutdated(): Promise<void> {
		const pattern = /dist\/bundle\.js\?v=([0-9a-f]+)/;
		const current = pattern.exec(import.meta.url)?.[1];
		if (!current || !this.isIdle()) return;
		try {
			// cache: 'reload' 會順便更新瀏覽器快取，接著 reload() 才不會又拿到舊的
			const res = await fetch(location.pathname, { cache: 'reload' });
			if (!res.ok) return;
			const latest = pattern.exec(await res.text())?.[1];
			// 等網路的時候店員可能已經開始打字，所以再確認一次
			if (!latest || latest === current || !this.isIdle()) return;
			// 同一版只試一次，免得快取沒更新時一直重新載入
			if (sessionStorage.getItem(RELOADED_FOR_KEY) === latest) return;
			sessionStorage.setItem(RELOADED_FOR_KEY, latest);
			location.reload();
		} catch {
			/* 沒網路就下次再檢查 */
		}
	}

	// ======================== 書封拍照 ========================

	private photoBlock(row: BookRow): string {
		const photo = this.photos.get(row.id);
		if (!photo) {
			return `
				<div class="photo-row">
					<button class="btn-photo" data-photo="${row.id}">📸 拍封面</button>
					<span class="photo-note photo-note--warn">⚠️ 還沒拍封面</span>
				</div>`;
		}
		return `
			<div class="photo-row">
				${photo.url ? `<img class="photo-thumb" src="${photo.url}" alt="第 ${row.id} 本的封面">` : '<span class="photo-note">📷 已拍</span>'}
				<span class="photo-note">${photo.saved ? '✓ 已存到相簿' : '送出時一起存'}</span>
				<button class="btn-photo btn-photo--ghost" data-photo="${row.id}">重拍</button>
			</div>`;
	}

	private takePhoto(rowId: number): void {
		const input = document.getElementById('input-cover') as HTMLInputElement | null;
		if (!input) return;
		this.photoFor = rowId;
		input.value = ''; // 同一本重拍也要觸發 change
		input.click();
	}

	private async handlePhotoTaken(file: File | undefined): Promise<void> {
		const rowId = this.photoFor;
		this.photoFor = null;
		if (!file || rowId === null) return;

		const row = this.rows.find(r => r.id === rowId);
		const book = row ? this.rowBook(row) : null;
		const named = nameCoverFile(file, book?.isbn || row?.manual?.isbn.trim() || row?.isbn.trim() || '');
		const generation = this.photoGeneration;

		// 畫面上只放小縮圖，原圖不進 <img>（原因見 makeThumbnail）
		let url = '';
		try {
			url = URL.createObjectURL(await makeThumbnail(named));
		} catch (error) {
			console.error(error);
		}
		// 縮圖做好之前可能已經按了「開始下一單」（列號會從 1 重來，不能只看列號），那張照片就不要了
		if (generation !== this.photoGeneration) {
			if (url) URL.revokeObjectURL(url);
			return;
		}

		const old = this.photos.get(rowId);
		if (old?.url) URL.revokeObjectURL(old.url);
		this.photos.set(rowId, { file: named, url, saved: false });
		if (this.rowsMissingPhoto().length === 0) {
			this.missingPhotosAcknowledged = false;
		}
		this.renderReview();
	}

	/** 把還沒存的封面一次交給系統存。必須由點擊直接呼叫。 */
	private async saveAllPhotos(): Promise<void> {
		const pending = [...this.photos.values()].filter(p => !p.saved);
		if (pending.length === 0) return;
		try {
			const outcome = await saveCoversToDevice(pending.map(p => p.file).filter((f): f is File => f !== null));
			if (outcome === 'cancelled') return;
			pending.forEach(p => { p.saved = true; p.file = null; });
			if (outcome === 'downloaded') UIUtils.showToast(`已下載 ${pending.length} 張封面`, 2000);
		} catch (error) {
			console.error(error);
			UIUtils.showToast('封面沒有存成功，完成頁可以再存一次', 3000);
		} finally {
			this.renderReview();
			this.renderResultPhotos();
		}
	}

	/**
	 * 完成畫面上列出還沒存的封面，就地存。不讓店員回到明細去存：那裡有「確認送出」，
	 * 回去再按一次就會重複寫入試算表。
	 */
	private renderResultPhotos(): void {
		const box = document.getElementById('result-photos');
		if (!box) return;
		const unsaved = this.rows.filter(r => this.photos.get(r.id) && !this.photos.get(r.id)!.saved);
		if (unsaved.length === 0) {
			box.innerHTML = '';
			return;
		}
		box.innerHTML = `
			<div class="banner banner--warn">有 ${unsaved.length} 張封面還沒存到相簿，開始下一單就會清掉。</div>
			<div class="photo-row">
				${unsaved.map(r => this.photos.get(r.id)!.url ? `<img class="photo-thumb" src="${this.photos.get(r.id)!.url}" alt="封面">` : '').join('')}
			</div>
			<button id="btn-save-all-photos" class="btn btn-secondary btn-large">存全部 ${unsaved.length} 張封面</button>`;
		document.getElementById('btn-save-all-photos')?.addEventListener('click', () => this.saveAllPhotos());
	}

	/** 會賣出（查得到書）卻還沒拍封面的書，回傳畫面上的序號（從 1 起算）。 */
	/** 還沒拍封面的列的 BookRow.id（rowsMissingPhoto 回傳的是畫面上的第幾本） */
	private rowsMissingPhotoIds(): number[] {
		return this.rows
			.filter(r => (r.manual || (r.candidates && r.candidates.length > 0)) && !this.photos.has(r.id))
			.map(r => r.id);
	}

	private rowsMissingPhoto(): number[] {
		return this.rows
			.map((r, i) => ({ r, no: i + 1 }))
			.filter(({ r }) => (r.manual || (r.candidates && r.candidates.length > 0)) && !this.photos.has(r.id))
			.map(({ no }) => no);
	}

	private unsavedPhotoCount(): number {
		let n = 0;
		this.photos.forEach(p => { if (!p.saved) n++; });
		return n;
	}

	private clearPhotos(): void {
		this.photoGeneration++;
		this.photos.forEach(p => { if (p.url) URL.revokeObjectURL(p.url); });
		this.photos.clear();
	}

	// ======================== 掃描 ========================

	private async openScanner(into: ScanInto): Promise<void> {
		this.scanInto = into;
		const target: ScanTarget = into.kind === 'carrier' ? 'carrier' : 'isbn';

		const heading = document.getElementById('scan-title');
		if (heading) {
			heading.textContent = target === 'carrier' ? '掃描發票載具條碼' : '掃描 ISBN 條碼';
		}
		this.setScanStatus('正在開啟相機…');
		document.getElementById('scan-overlay')?.classList.remove('hidden');

		try {
			await this.scanner.startScanner('reader', (code) => this.handleScanned(code), target);
			this.setScanStatus(target === 'carrier' ? '對準載具條碼，手機離遠一點才對得到焦' : '對準書背的條碼');
		} catch (error) {
			console.error(error);
			this.setScanStatus((error as Error).message);
		}
	}

	private handleScanned(code: string): void {
		const into = this.scanInto;
		if (!into) return;

		if (into.kind === 'carrier') {
			const value = code.trim().toUpperCase();
			const input = document.getElementById('input-carrier') as HTMLInputElement | null;
			if (input) input.value = value;
			this.renderCarrierReadout();
			this.syncDefaultName();
			this.closeScanner();
			UIUtils.showToast(`已帶入載具 ${value}`, 2000);
			return;
		}

		const value = normalizeISBN(code);
		const row = this.rows.find(r => r.id === into.rowId);
		if (row) {
			row.isbn = value;
			this.renderRows();
		}
		this.closeScanner();
		UIUtils.showToast(`已帶入 ${value}`, 2000);
	}

	private closeScanner(): void {
		this.scanner.stopScanner();
		document.getElementById('scan-overlay')?.classList.add('hidden');
		this.scanInto = null;
	}

	private setScanStatus(message: string): void {
		const el = document.getElementById('scan-status');
		if (el) el.textContent = message;
	}

	// ======================== 共用 ========================

	/**
	 * 點頁首的 1／2／3 直接跳到那一步（店主要求）。往前跳走跟「下一步」一樣的檢查，
	 * 檢查沒過就停在擋下來的那一步並跳出提醒。完成畫面沒有步驟列：從那裡回確認頁
	 * 再按送出，同一單會寫兩次。
	 */
	private goToStep(step: number): void {
		if (this.submitting) return;
		const view = document.querySelector('.view.active')?.id;
		if (view === 'view-result') return;
		if (step === 1 && view !== 'view-form') {
			this.backToForm();
		} else if (step === 2) {
			if (view === 'view-form') this.handleLookup();
			else if (view === 'view-review') this.switchView('view-goods');
		} else if (step === 3) {
			if (view === 'view-form') {
				this.handleLookup();
				// 查詢被擋下就還在第 1 步，不要再往前
				if (document.querySelector('.view.active')?.id !== 'view-goods') return;
			}
			if (document.querySelector('.view.active')?.id === 'view-goods') this.goToReview();
		}
	}

	private switchView(id: string): void {
		document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
		document.getElementById(id)?.classList.add('active');
		window.scrollTo(0, 0);
	}

	// ======================== 登入 ========================

	private renderLoginChip(): void {
		const chip = document.getElementById('cashier-name');
		if (chip) chip.textContent = isLoggedIn() ? getCashier() || '已登入' : '未登入';
	}

	private setLoginResult(message: string, kind: 'ok' | 'err' | 'busy'): void {
		const box = document.getElementById('connection-result');
		if (!box) return;
		box.className = `connection-result${kind === 'busy' ? '' : ` connection-result--${kind}`}`;
		box.textContent = message;
	}

	private openLogin(): void {
		const status = document.getElementById('login-status');
		if (status) {
			status.textContent = !accessConfigured()
				? '管理者還沒產生密碼（tools/make-access.mjs），暫時不能登入。沒登入還是可以算帳，但不會寫進試算表。'
				: isLoggedIn() ? `目前登入：${getCashier() || '（沒有名字）'}` : '這台手機還沒登入。沒登入可以算帳，但不能寫進試算表。';
		}
		const pw = document.getElementById('input-password') as HTMLInputElement;
		pw.value = '';
		this.setPasswordVisible(false);
		document.getElementById('connection-result')?.classList.add('hidden');
		document.getElementById('btn-logout')?.classList.toggle('hidden', !isLoggedIn());
		document.getElementById('btn-test-connection')?.classList.toggle('hidden', !isLoggedIn());
		UIUtils.showModal('modal-settings');
	}

	/** 密碼欄預設隱藏；按「顯示」才看得到（密碼有中文時，iPhone 要這樣才打得進去） */
	private setPasswordVisible(visible: boolean): void {
		const pw = document.getElementById('input-password') as HTMLInputElement | null;
		const toggle = document.getElementById('btn-toggle-password');
		if (pw) pw.type = visible ? 'text' : 'password';
		if (toggle) {
			toggle.textContent = visible ? '隱藏' : '顯示';
			toggle.setAttribute('aria-pressed', String(visible));
		}
	}

	private async login(): Promise<void> {
		const input = document.getElementById('input-password') as HTMLInputElement;
		const button = document.getElementById('btn-login') as HTMLButtonElement;
		const password = input.value.trim();
		if (!password) {
			this.setLoginResult('請輸入密碼。', 'err');
			return;
		}
		button.disabled = true;
		this.setLoginResult('檢查密碼中…（要幾秒鐘）', 'busy');
		try {
			const url = await unlockUrl(password);
			if (!url) {
				this.setLoginResult('密碼不對。請再確認一次。', 'err');
				return;
			}
			// 解得開只代表這組密碼發過；還要問 Apps Script 它現在是否有效
			const result = await testConnection(url, password);
			if (!result.ok) {
				this.setLoginResult(result.message, 'err');
				return;
			}
			saveLogin(url, password, result.cashier ?? '');
			this.renderLoginChip();
			this.renderTotals();
			UIUtils.hideModal('modal-settings');
			UIUtils.showToast(`已登入：${result.cashier || '（沒有名字）'}`, 2500);
		} catch (error) {
			console.error(error);
			this.setLoginResult('登入時發生錯誤，請重新整理再試一次。', 'err');
		} finally {
			button.disabled = false;
		}
	}

	private bindLogin(): void {
		document.getElementById('btn-settings')?.addEventListener('click', () => this.openLogin());
		document.getElementById('btn-login')?.addEventListener('click', () => this.login());
		document.getElementById('btn-toggle-password')?.addEventListener('click', () => {
			const pw = document.getElementById('input-password') as HTMLInputElement;
			this.setPasswordVisible(pw.type === 'password');
			pw.focus();
		});
		document.getElementById('input-password')?.addEventListener('keydown', (e) => {
			if ((e as KeyboardEvent).key === 'Enter') this.login();
		});
		document.getElementById('btn-logout')?.addEventListener('click', () => {
			if (!confirm('登出後，這台手機要重新輸入密碼才能寫入試算表。確定嗎？')) return;
			clearLogin();
			this.renderLoginChip();
			this.renderTotals();
			this.openLogin();
		});
		document.getElementById('btn-test-connection')?.addEventListener('click', async (e) => {
			const button = e.currentTarget as HTMLButtonElement;
			button.disabled = true;
			this.setLoginResult('測試中…', 'busy');
			try {
				const result = await testConnection(getWebAppUrl(), getSecret());
				this.setLoginResult(result.message, result.ok ? 'ok' : 'err');
			} finally {
				button.disabled = false;
			}
		});
		document.getElementById('btn-cancel-settings')?.addEventListener('click', () => {
			UIUtils.hideModal('modal-settings');
		});
	}

	private bindEvents(): void {
		document.getElementById('btn-add-book')?.addEventListener('click', () => this.addRow());
		// 上一步／下一步在每個畫面的頁首、頁尾各有一組，所以用 data-nav 綁，不用 id
		const nav: Record<string, () => void> = {
			'to-goods': () => this.handleLookup(),
			'to-form': () => this.backToForm(),
			'to-review': () => this.goToReview(),
			'back-goods': () => this.switchView('view-goods'),
			'submit': () => this.handleSubmit(),
			'new-order': () => this.resetOrder()
		};
		document.querySelectorAll<HTMLButtonElement>('[data-nav]').forEach(btn => {
			btn.addEventListener('click', () => nav[btn.dataset.nav ?? '']?.());
		});
		document.querySelectorAll<HTMLButtonElement>('[data-step]').forEach(btn => {
			btn.addEventListener('click', () => this.goToStep(Number(btn.dataset.step)));
		});
		document.getElementById('btn-add-custom')?.addEventListener('click', () => this.addCustomGoods());
		// 店員自己打姓名後就不再自動覆蓋；清空的話恢復自動
		document.getElementById('input-name')?.addEventListener('input', (e) => {
			this.nameIsAuto = (e.target as HTMLInputElement).value.trim() === '';
		});
		document.getElementById('input-name')?.addEventListener('change', () => this.syncDefaultName());
		document.getElementById('input-carrier')?.addEventListener('input', (e) => {
			// 載具只有大寫字母；打成小寫 o 的話一律轉大寫，游標留在原處
			const input = e.target as HTMLInputElement;
			const upper = input.value.toUpperCase();
			if (upper !== input.value) {
				const pos = input.selectionStart;
				input.value = upper;
				if (pos !== null) input.setSelectionRange(pos, pos);
			}
			this.renderCarrierReadout();
			this.syncDefaultName();
		});
		document.getElementById('goods-search')?.addEventListener('input', (e) => {
			this.goodsQuery = (e.target as HTMLInputElement).value;
			this.renderGoods();
		});

		document.getElementById('input-cover')?.addEventListener('change', (e) => {
			const input = e.target as HTMLInputElement;
			const file = input.files?.[0];
			// 拿到檔案就清空，別讓瀏覽器把它記進分頁狀態（原因見 index.html 的 input-cover）
			input.value = '';
			this.handlePhotoTaken(file);
		});

		document.getElementById('btn-scan-carrier')?.addEventListener('click', () => {
			this.openScanner({ kind: 'carrier' });
		});

		document.getElementById('btn-close-scan')?.addEventListener('click', () => this.closeScanner());
		// 切到背景（鎖螢幕、切 App、換分頁）就把相機關掉。scanner.ts 本來就假設離開頁面時有人關，
		// 但結帳器一直沒做：掃描畫面開著離開的話，相機和每 100ms 一次的解碼在背景一直掛著，
		// iOS 會把這種分頁收掉，回來時瀏覽器只好整頁重新載入。回來再按一次 📷 就好。
		const releaseCamera = () => { if (document.hidden && this.scanInto) this.closeScanner(); };
		document.addEventListener('visibilitychange', releaseCamera);
		document.addEventListener('visibilitychange', () => { if (!document.hidden) this.reloadIfOutdated(); });
		window.addEventListener('pagehide', () => { if (this.scanInto) this.closeScanner(); });
		document.getElementById('btn-cancel-scan')?.addEventListener('click', () => this.closeScanner());

		this.bindLogin();
	}
}

if (document.readyState === 'loading') {
	document.addEventListener('DOMContentLoaded', () => new CheckoutApp());
} else {
	new CheckoutApp();
}
