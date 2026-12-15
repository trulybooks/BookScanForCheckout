import { parseCSV } from './catalog.js';

/**
 * 書以外的商品（飲料、甜點、明信片、文具…）。來源是店主另一張 Google Sheet 的
 * 「給結帳系統抓」分頁，跟書目一樣直接在瀏覽器抓 CSV export（會回 CORS *）。
 *
 * 這張表是給人看的排版，不是乾淨的資料表：第一列是一句提醒、第二列只有「售價」，
 * 中間還夾著「庫存／12/11 進／銷售統計」之類的小標題列，所以沒有可以靠欄名對應的表頭。
 * 只能照欄位位置讀：A 分類、B 品號、C 品名、D 售價（例如「NT$110」）。E 之後是店主
 * 自己記的庫存與銷售，結帳器不讀也不寫。
 *
 * 一列只有在品號、品名都有、售價讀得出正整數時才算商品，標題列和空白列自然被略過。
 */
const GOODS_CSV_URL =
	'https://docs.google.com/spreadsheets/d/1jr4zPFdsXxAW0a4JbG4MIbx6yerC6ABesVGu_d1TVQw/export?format=csv&gid=975284688';

export interface GoodsItem {
	category: string;
	/** 品號，寫進結帳表的 F 欄（ISBN 欄），讓店長對得回商品表 */
	code: string;
	name: string;
	price: number;
}

/** 「NT$1,100」「110」「$ 110」都讀成 110；讀不出正整數就回 null。 */
export function parsePrice(raw: string): number | null {
	const digits = (raw || '').replace(/NT\$|\$|,|\s/gi, '');
	if (!/^\d+$/.test(digits)) return null;
	const n = Number(digits);
	return n > 0 ? n : null;
}

export function toGoods(rows: string[][]): GoodsItem[] {
	const items: GoodsItem[] = [];
	for (const row of rows) {
		const category = (row[0] ?? '').trim();
		const code = (row[1] ?? '').trim();
		const name = (row[2] ?? '').trim();
		const price = parsePrice(row[3] ?? '');
		if (!code || !name || price === null) continue;
		items.push({ category: category || '其他', code, name, price });
	}
	return items;
}

export class GoodsCatalog {
	private items: GoodsItem[] = [];
	private loaded = false;

	static fromCSV(text: string): GoodsCatalog {
		const goods = new GoodsCatalog();
		goods.items = toGoods(parseCSV(text));
		goods.loaded = true;
		return goods;
	}

	async load(): Promise<void> {
		const res = await fetch(`${GOODS_CSV_URL}&_=${Date.now()}`);
		if (!res.ok) throw new Error(`商品表載入失敗（HTTP ${res.status}）`);
		const items = toGoods(parseCSV(await res.text()));
		// 欄位被搬動時會一項都讀不到。大聲壞掉，不要讓店員以為店裡沒有商品可賣
		if (items.length === 0) throw new Error('商品表讀不到任何商品，可能欄位被搬動了（應為 A 分類、B 品號、C 品名、D 售價）');
		this.items = items;
		this.loaded = true;
	}

	get all(): readonly GoodsItem[] {
		return this.items;
	}

	get size(): number {
		return this.items.length;
	}

	get isLoaded(): boolean {
		return this.loaded;
	}

	byCode(code: string): GoodsItem | undefined {
		return this.items.find(i => i.code === code);
	}
}
