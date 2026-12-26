import { prepareZXingModule, readBarcodes, type ReaderOptions } from 'zxing-wasm/reader';
import { findLabelSpan } from './labelCrop.js';

// Serve the wasm binary from our own dist/ (copied there by the build script)
// instead of the default CDN, so scanning works without third-party fetches.
// The path is resolved against the document URL, which works both locally and
// under the /BookScan/ GitHub Pages base path.
prepareZXingModule({
	overrides: {
		locateFile: (path: string, prefix: string) =>
			path.endsWith('.wasm') ? `dist/${path}` : prefix + path
	}
});

/**
 * 掃描目標。結帳要掃兩種完全不同的東西，格式與驗證都不一樣，
 * 混在一起掃會互相誤判——例如載具的 Code 39 內容剛好是 8 位數時。
 */
export type ScanTarget = 'isbn' | 'carrier';

const READER_OPTIONS: Record<ScanTarget, ReaderOptions> = {
	isbn: {
		formats: ['EAN13', 'EAN8', 'UPCA', 'UPCE', 'Code128'],
		tryHarder: true
	},
	// 手機條碼載具印的是 Code 39，而且必須是「標準」模式。
	// 只寫 'Code39' 的話 zxing 會連 Full ASCII 擴充模式一起試，那個模式把
	// `/A`–`/O`、`/Z` 當成跳脫序列翻譯成標點——`/CFVXNN5` 被讀成 `#FVXNN5`，
	// 再被下面的驗證擋掉，畫面上就是「一直對不到」。載具的 `/` 是字面上的斜線，
	// 不是跳脫字元。（用 掃描失敗的條碼/ 裡的實機截圖驗證過。）
	carrier: {
		formats: ['Code39Std'],
		tryHarder: true
	}
};

/** 手機條碼載具：`/` 開頭，後面 7 碼（大寫英數與 + - .），共 8 碼。 */
function isValidCarrier(code: string): boolean {
	return /^\/[0-9A-Z+\-.]{7}$/.test(code.trim().toUpperCase());
}

function isValidISBN(code: string): boolean {
	const clean = code.replace(/[-\s]/g, '');
	// 13 碼 EAN-13／ISBN-13，或 10 碼 ISBN-10
	return /^\d{13}$/.test(clean) || /^\d{9}[0-9X]$/i.test(clean);
}

const VALIDATORS: Record<ScanTarget, (code: string) => boolean> = {
	isbn: isValidISBN,
	carrier: isValidCarrier
};

/**
 * 載具模式把鏡頭放大約 2 倍。
 *
 * 載具卡很小，大家會把手機貼很近去拍，但新款 iPhone 主鏡頭的最短對焦距離約
 * 15–20cm，貼太近整條碼就糊掉（內建相機會自動切微距，網頁拿不到）。實機截圖
 * 掃描失敗的條碼/image.jpg 就是這樣：細線都有疊影，任何解碼參數都救不回來。
 * 放大之後，條碼要佔滿掃描框得把手機拿遠一點，自然回到對得到焦的距離。
 *
 * 只在瀏覽器回報支援 zoom 時才套用，不支援就照舊；失敗也不影響掃描。
 */
const CARRIER_ZOOM = 2;

async function applyCarrierZoom(stream: MediaStream): Promise<void> {
	const track = stream.getVideoTracks()[0];
	const caps = (track?.getCapabilities?.() ?? {}) as { zoom?: { min: number; max: number } };
	if (!track || !caps.zoom) return;
	const zoom = Math.min(caps.zoom.max, Math.max(caps.zoom.min, CARRIER_ZOOM));
	try {
		await track.applyConstraints({ advanced: [{ zoom } as MediaTrackConstraintSet] });
	} catch (error) {
		console.warn('Zoom not applied:', error);
	}
}

// Central region of the camera frame that gets cropped out and decoded,
// as fractions of the frame size. Cropping before decoding is essential:
// zxing fails on a full frame where the barcode is a small part of a busy
// scene, but succeeds on the same pixels cropped to just the barcode area
// (verified against real photos). Wide and short to match EAN-13 geometry.
const SCAN_REGION = { width: 0.9, height: 0.4 };

const SCAN_INTERVAL_MS = 120;

/**
 * Service for scanning ISBN barcodes from the device camera.
 *
 * Pipeline: getUserMedia video stream → crop the central scan region of each
 * frame into a canvas → decode with zxing-wasm (zxing-cpp compiled to
 * WebAssembly, much stronger at 1D barcodes than JS decoders, and the same
 * on every platform — no reliance on the flaky iOS native BarcodeDetector).
 */
export class ScannerService {
	private stream: MediaStream | null = null;
	private videoEl: HTMLVideoElement | null = null;
	private canvasEl: HTMLCanvasElement | null = null;
	private containerEl: HTMLElement | null = null;
	private scanTimer: ReturnType<typeof setTimeout> | null = null;
	private isScanning: boolean = false;

	/**
	 * 要先看到「畫面中沒有條碼」的一幀，才會回報下一次掃到的結果。
	 *
	 * 這是為了同頁導向的返回流程：從單書頁按上一頁回來時相機會重新啟動，若鏡頭
	 * 還對著剛才那本書，會立刻又解碼成功、又把整頁導走——使用者看到的是「上一頁
	 * 按了沒用」。要求中間至少有一幀是空的，等於要求鏡頭真的離開過書本，
	 * 返回後就會穩穩停在掃描器上。
	 *
	 * 刻意不是「記住上一個條碼、相同就略過」：很多書在 ISBN 旁邊還印了第二個
	 * 條碼（例如 471… 開頭的內部碼），兩個碼會交替被讀到，依條碼比對的做法完全
	 * 擋不住。而且那種做法會讓同一本書沒辦法再掃一次；這裡不限制內容，
	 * 鏡頭移開再回來就能重掃同一本。
	 */
	private armed: boolean = false;

	/**
	 * 啟動中的防護。isScanning 要等 getUserMedia 與 video.play() 兩個 await 都
	 * 回來才會變成 true，光靠它擋不住重入：返回本頁時 pageshow 與 visibilitychange
	 * 會幾乎同時各呼叫一次啟動，兩邊都在 await 裡、都看到 isScanning 還是 false，
	 * 於是各自開一條相機串流。this.stream 被後者覆蓋，前者的 track 就再也停不掉，
	 * 每返回一次洩漏一條，幾次之後相機就開不起來了。
	 * 這個旗標是同步設定的，所以第二個呼叫進不來。
	 */
	private isStarting: boolean = false;

	/**
	 * 啟動世代。stopScanner 會把它 +1，讓還在 await 中的那次啟動知道自己已經作廢，
	 * 拿到串流後立刻收掉而不是接手——否則「啟動途中就離開頁面」會留下開著的相機。
	 */
	private startGeneration: number = 0;

	/**
	 * 暫停解碼但保留相機串流。開啟書籍疊層時用：停掉解碼避免疊層後面繼續觸發，
	 * 但不關相機——關掉再開要等 getUserMedia 重新協商，關閉疊層想馬上掃下一本
	 * 就會卡住半秒以上。整個相機的關閉留給離開頁面時（visibilitychange）處理。
	 */
	private isPaused: boolean = false;

	/** scanFrame 的參照，resumeScanning 用它把迴圈接回去。 */
	private resumeLoop: (() => void) | null = null;

	/**
	 * Initialize the scanner
	 */
	async startScanner(
		elementId: string,
		onSuccess: (decodedText: string) => void,
		target: ScanTarget = 'isbn',
		onError?: (error: string) => void
	): Promise<void> {
		// 已在執行或正在啟動就安靜返回。這是返回本頁時的正常情況，不是錯誤——
		// 丟例外的話呼叫端會把它當成相機失敗，顯示錯誤訊息和「開啟相機」按鈕。
		if (this.isScanning || this.isStarting) {
			return;
		}

		const container = document.getElementById(elementId);
		if (!container) {
			throw new Error(`Scanner container #${elementId} not found`);
		}

		this.isStarting = true;
		const generation = ++this.startGeneration;

		let stream: MediaStream;
		try {
			stream = await navigator.mediaDevices.getUserMedia({
				audio: false,
				video: {
					facingMode: 'environment',
					width: { ideal: 1920 },
					height: { ideal: 1080 }
				}
			});
		} catch (error) {
			this.isStarting = false;
			console.error('Error starting scanner:', error);
			throw new Error('Failed to start camera. Please grant camera permissions.');
		}

		// 等待期間若已被 stop（例如掃到條碼要離開頁面了），這條串流沒人要，直接收掉
		if (generation !== this.startGeneration) {
			stream.getTracks().forEach(track => track.stop());
			this.isStarting = false;
			return;
		}

		this.stream = stream;
		if (target === 'carrier') await applyCarrierZoom(stream);

		// 手機相機給的是直式影像，寬度撐滿的話影片比螢幕還高：掃描框（影片正中間，
		// 也是唯一被解碼的區域）會掉到螢幕外，結帳的取消鍵也被擠出畫面。
		//
		// 作法：影片維持原比例、寬度撐滿，外層 wrapper 以 --scan-video-max-h 限高並
		// 裁掉上下，flex 置中讓看到的是畫面正中間那一段。掃描框放在 inner 裡，inner 的
		// 大小就是完整影片，所以框的百分比仍然精準對應被解碼的區域，而且一定在可視範圍中間。
		// （試過把影片整個縮小塞進去，兩側留一大片黑邊，實機上很難看。）
		const wrapper = document.createElement('div');
		wrapper.style.position = 'relative';
		wrapper.style.width = '100%';
		wrapper.style.maxHeight = 'var(--scan-video-max-h, none)';
		wrapper.style.overflow = 'hidden';
		wrapper.style.display = 'flex';
		wrapper.style.alignItems = 'center';

		const inner = document.createElement('div');
		inner.style.position = 'relative';
		inner.style.width = '100%';
		inner.style.flexShrink = '0';
		wrapper.appendChild(inner);

		const video = document.createElement('video');
		// playsinline is required on iOS or the video hijacks the whole screen
		video.setAttribute('playsinline', '');
		video.muted = true;
		video.srcObject = this.stream;
		video.style.display = 'block';
		video.style.width = '100%';
		inner.appendChild(video);

		const overlay = document.createElement('div');
		overlay.style.position = 'absolute';
		overlay.style.left = `${((1 - SCAN_REGION.width) / 2) * 100}%`;
		overlay.style.top = `${((1 - SCAN_REGION.height) / 2) * 100}%`;
		overlay.style.width = `${SCAN_REGION.width * 100}%`;
		overlay.style.height = `${SCAN_REGION.height * 100}%`;
		overlay.style.border = '3px solid rgba(255, 255, 255, 0.9)';
		overlay.style.borderRadius = '8px';
		overlay.style.boxShadow = '0 0 0 4000px rgba(0, 0, 0, 0.35)';
		overlay.style.pointerEvents = 'none';
		inner.appendChild(overlay);

		container.innerHTML = '';
		container.appendChild(wrapper);

		this.containerEl = container;
		this.videoEl = video;

		try {
			await video.play();
		} catch (error) {
			this.isStarting = false;
			console.error('Error playing camera stream:', error);
			this.cleanup();
			throw new Error('Failed to start camera. Please grant camera permissions.');
		}

		if (generation !== this.startGeneration) {
			this.isStarting = false;
			this.cleanup();
			return;
		}

		this.isStarting = false;
		this.isScanning = true;
		this.isPaused = false;
		this.armed = false;

		const canvas = document.createElement('canvas');
		this.canvasEl = canvas;
		const ctx = canvas.getContext('2d', { willReadFrequently: true });

		const scanFrame = async (): Promise<void> => {
			// 世代不符表示這個迴圈已經被後來的啟動取代，直接結束。沒有這道檢查的話
			// 舊迴圈會繼續跑，兩個迴圈共用 armed：一個看到空白幀把它設為 true，
			// 另一個下一幀就消耗掉，「要先看到一幀沒有條碼」的保護等於失效。
			if (generation !== this.startGeneration) return;
			if (!this.isScanning || this.isPaused || !this.videoEl || !ctx) return;

			if (this.videoEl.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && this.videoEl.videoWidth > 0) {
				const vw = this.videoEl.videoWidth;
				const vh = this.videoEl.videoHeight;
				// 影片上下被 wrapper 裁掉時，掃描框與解碼範圍都不能超出看得到的那一段，
				// 否則框線被切掉、使用者也不知道該對哪裡。大部分手機不會碰到這個上限。
				const visible = inner.clientHeight > 0 ? wrapper.clientHeight / inner.clientHeight : 1;
				const regionH = Math.min(SCAN_REGION.height, visible * 0.9);
				const topPct = `${((1 - regionH) / 2) * 100}%`;
				if (overlay.style.top !== topPct) {
					overlay.style.top = topPct;
					overlay.style.height = `${regionH * 100}%`;
				}
				const cw = Math.floor(vw * SCAN_REGION.width);
				const ch = Math.floor(vh * regionH);
				const cx = Math.floor((vw - cw) / 2);
				const cy = Math.floor((vh - ch) / 2);

				canvas.width = cw;
				canvas.height = ch;
				ctx.drawImage(this.videoEl, cx, cy, cw, ch, 0, 0, cw, ch);

				try {
					const frame = ctx.getImageData(0, 0, cw, ch);
					let results = await readBarcodes(frame, READER_OPTIONS[target]);

					// 讀不到時，若畫面裡有條碼標籤，就只框住標籤再試一次。專治條碼印在小白
					// 標籤上、外面緊接彩色封面的書——zxing 會因為「兩側沒有空白區」拒讀。
					// 詳見 labelCrop.ts。
					if (!results.some(r => r.isValid)) {
						const span = findLabelSpan(frame);
						if (span) {
							results = await readBarcodes(ctx.getImageData(span.x, span.y, span.w, span.h), READER_OPTIONS[target]);
						}
					}

					let found: string | null = null;
					for (const result of results) {
						if (result.isValid && VALIDATORS[target](result.text)) {
							found = result.text;
							break;
						}
					}

					if (!found) {
						// 看到乾淨的一幀就重新上膛
						this.armed = true;
					} else if (this.armed) {
						this.armed = false;
						onSuccess(found);
						return;
					}
				} catch (error) {
					// Real decode-infrastructure errors only — "no barcode in
					// frame" is an empty result, not an exception.
					console.warn('Scan error:', error);
					onError?.(String(error));
				}
			}

			this.scanTimer = setTimeout(scanFrame, SCAN_INTERVAL_MS);
		};

		this.resumeLoop = scanFrame;
		scanFrame();
	}

	/** 暫停解碼，保留相機串流。 */
	pauseScanning(): void {
		if (!this.isScanning || this.isPaused) return;

		this.isPaused = true;
		if (this.scanTimer !== null) {
			clearTimeout(this.scanTimer);
			this.scanTimer = null;
		}
	}

	/**
	 * 恢復解碼。armed 會歸零，所以要重新看到一幀沒有條碼才會再觸發——關掉疊層時
	 * 鏡頭通常還對著剛掃完的那本書，不歸零的話會立刻又把同一本開起來。
	 */
	resumeScanning(): void {
		if (!this.isScanning || !this.isPaused) return;

		this.isPaused = false;
		this.armed = false;
		this.resumeLoop?.();
	}

	/**
	 * Stop the scanner
	 */
	async stopScanner(): Promise<void> {
		// 先讓任何進行中的啟動作廢，再處理已經在跑的那一份。順序不能反過來：
		// 只在 isScanning 為 true 時才動作的話，「啟動途中被停掉」那條串流會漏掉。
		this.startGeneration++;

		if (!this.isScanning) {
			return;
		}
		this.cleanup();
	}

	/**
	 * Check if scanner is currently running
	 */
	isRunning(): boolean {
		return this.isScanning;
	}

	private cleanup(): void {
		this.isScanning = false;
		this.isPaused = false;
		this.resumeLoop = null;

		if (this.scanTimer !== null) {
			clearTimeout(this.scanTimer);
			this.scanTimer = null;
		}

		if (this.stream) {
			this.stream.getTracks().forEach(track => track.stop());
			this.stream = null;
		}

		// 立刻放掉影格與畫布，不等瀏覽器自己回收：iOS 會優先收掉佔記憶體多的分頁
		if (this.videoEl) {
			this.videoEl.pause();
			this.videoEl.srcObject = null;
		}
		if (this.canvasEl) {
			this.canvasEl.width = this.canvasEl.height = 0;
			this.canvasEl = null;
		}

		if (this.containerEl) {
			this.containerEl.innerHTML = '';
			this.containerEl = null;
		}
		this.videoEl = null;
	}
}
