/**
 * 書封拍照：店主要留存賣出的書的封面，照片只需要留在這支手機裡。
 *
 * 不上傳、不壓縮、不處理照片——拍完就交給系統存。限制要知道：
 * - 網頁開不了 iOS 內建的「相機」App。`<input capture>` 會直接跳出系統的拍照畫面，
 *   是最接近的作法。
 * - 用 input 拍的照片**不會**自動進相簿（只是一個交給網頁的檔案），網頁也沒辦法
 *   默默寫進相簿。所以是在按「確認送出」時，把整單的照片一次交給分享選單，
 *   店員選「儲存 N 張影像」。navigator.share 必須由使用者的點擊觸發，不能在拍完的
 *   change 事件裡自動叫——那時候已經沒有使用者手勢，iOS 會拒絕。
 * - 不支援分享檔案的瀏覽器（例如電腦）退回成下載。
 */

export interface CoverPhoto {
	/** 原圖。存進相簿後就設成 null 放掉，一張好幾 MB，不要留到下一單 */
	file: File | null;
	/**
	 * 小縮圖（makeThumbnail）的 object URL，換掉或清空時要 revoke。
	 * 縮圖做不出來時是空字串，畫面只顯示文字——不退回用原圖，那正是會讓分頁被砍的東西。
	 */
	url: string;
	saved: boolean;
}

/** 檔名：ISBN_日期-時間，方便之後在相簿或檔案裡對得上是哪一本。 */
export function nameCoverFile(raw: File, isbn: string): File {
	const d = new Date();
	const pad = (n: number) => String(n).padStart(2, '0');
	const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
	const ext = raw.type === 'image/png' ? 'png' : raw.type === 'image/heic' ? 'heic' : 'jpg';
	const base = (isbn || 'book').replace(/[^0-9A-Za-z-]/g, '') || 'book';
	return new File([raw], `${base}_${stamp}.${ext}`, { type: raw.type || 'image/jpeg' });
}

export type SaveOutcome = 'saved' | 'cancelled' | 'downloaded';

/**
 * 一次把多張封面交給系統存（分享選單會顯示「儲存 N 張影像」）。
 * 一定要在使用者點擊的 handler 裡、任何 await 之前呼叫：iOS 只在點擊後的短暫時間內
 * 允許叫出分享選單，先去等網路請求就會過期而被拒絕。
 */
export async function saveCoversToDevice(files: File[]): Promise<SaveOutcome> {
	if (files.length === 0) return 'saved';

	if (navigator.canShare?.({ files })) {
		try {
			await navigator.share({ files });
			return 'saved';
		} catch (error) {
			if ((error as DOMException).name === 'AbortError') return 'cancelled';
			throw error;
		}
	}

	// 不能分享檔案的瀏覽器（例如電腦）：逐張下載
	for (const file of files) {
		const a = document.createElement('a');
		a.href = URL.createObjectURL(file);
		a.download = file.name;
		document.body.appendChild(a);
		a.click();
		a.remove();
		setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
	}
	return 'downloaded';
}

/**
 * 做一張小縮圖給畫面用。
 *
 * 不能直接拿原始照片當 <img>：iPhone 拍的是 1200 萬～4800 萬像素，縮在 56px 的框裡顯示，
 * 瀏覽器還是要把整張解碼進記憶體（一張 50～200 MB），而且每次重畫明細都重來一次。
 * 拍個幾本，iOS 就把 Safari 的分頁砍掉重新載入，整單資料跟著不見。
 * 這裡只解碼一次原圖、畫成小圖就放掉；原始檔案照樣留著，存到相簿的是原圖。
 */
export async function makeThumbnail(file: Blob, maxSide = 240): Promise<Blob> {
	const src = URL.createObjectURL(file);
	const img = new Image();
	const canvas = document.createElement('canvas');
	try {
		img.src = src;
		await img.decode();
		const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
		canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
		canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
		const ctx = canvas.getContext('2d');
		if (!ctx) throw new Error('canvas 無法使用');
		ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
		const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.8));
		if (!blob) throw new Error('縮圖產生失敗');
		return blob;
	} finally {
		// 盡快放掉原圖的解碼結果與畫布，iOS 對單一分頁的記憶體很嚴格
		img.src = '';
		canvas.width = canvas.height = 0;
		URL.revokeObjectURL(src);
	}
}
