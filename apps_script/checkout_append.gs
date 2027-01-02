/**
 * 結帳掃描器的寫入端點。
 *
 * ⚠️ 這個檔案在公開的 GitHub repo 裡。試算表 ID 和密碼**不寫在程式碼裡**，而是放在
 * Apps Script 的「指令碼屬性」（專案設定 → 指令碼屬性）。所以更新程式時整份貼上就好，
 * 不用重填任何一行，也不會不小心把它們提交出去。
 *
 * 需要的指令碼屬性：
 *   SPREADSHEET_ID  結帳試算表的 ID（網址 /d/ 與 /edit 中間那段）
 *   PASSWORDS       密碼清單，JSON：{"密碼": "名字", ...}
 *                   名字會寫進備註「結帳：名字」。由 tools/make-access.mjs 產生，
 *                   之後要改名字直接改這裡；要停用某組密碼，把那一項刪掉就好，立即生效。
 *
 * 第一次部署：
 * 1. https://script.google.com → 新增專案（不要從 Sheet 的「擴充功能」進入）。
 * 2. 把這個檔案整個貼進去，取代預設的 Code.gs。
 * 3. 專案設定（齒輪）→ 指令碼屬性 → 加上 SPREADSHEET_ID、PASSWORDS。
 * 4. 跑一次 testConnection()，確認找得到分頁、密碼清單讀得到。這個測試是唯讀的。
 *    - 第一次會跳授權；出現「Google 尚未驗證這個應用程式」時點「進階」→「前往…」。
 * 5. 部署 → 新增部署作業 → 網頁應用程式：執行身分「我」、誰可以存取「任何人」。
 * 6. 拿到的 …/exec 網址交給 tools/make-access.mjs 加密進網頁（網址本身不進 repo）。
 *
 * 之後更新程式：整份貼上 →「管理部署作業」→ 鉛筆 → 版本選「新版本」→ 部署。
 * 不要用「新增部署作業」：那會產生新網址，網頁裡加密的網址就失效了。
 *
 * 資安限制：「誰可以存取：任何人」是無認證端點，靠的是密碼。網頁裡的網址是用各組密碼
 * 加密的，外人看不到；有密碼的人看得到網址，但密碼被刪掉後就寫不進來。
 * 損害上限是「被灌入垃圾列」：腳本只寫 ISBN 與商品都空白的列，不覆蓋、不刪除、
 * 也不回傳試算表內容。
 */

var SHEET_GID = 679387958;

// 表頭在第 2 行，資料從第 3 行開始。
var HEADER_ROW = 2;
var FIRST_DATA_ROW = 3;

// 1-indexed 欄位位置。只寫下面這幾欄，其餘維持原樣。
//
// ⚠️ 不寫 A 欄（訂單編號）。店長在試算表裡用公式自己算（版本 4 起），寫值會把公式蓋掉。
var COL_DATE = 2;     // B 購買日期
var COL_NAME = 3;     // C 姓名
var COL_CARRIER = 4;  // D 會員編號/發票（發票載具編號）
var COL_ISBN = 6;     // F ISBN
var COL_ITEM = 7;    // G 商品
var COL_QTY = 8;     // H 數量
var COL_PRICE = 9;   // I 單價
var COL_PAYMENT = 13; // M 付款方式
var COL_NOTE = 16;    // P 備註
//
// ⚠️ 不要寫 J 欄（金額）。那是公式（數量 × 單價），填了 H、I 欄它就會自己算出來；
// 直接寫值會把公式蓋掉，之後那一列就不會再跟著變動。

var MAX_ITEMS = 50;
var MAX_QUANTITY = 99;

// 這支腳本的介面版本，會回傳給前端。前端（src/sheet.ts 的 REQUIRED_API_VERSION）發現
// 部署的是舊版就報錯，而不是讓新欄位被默默忽略。改了 payload 就把這個數字加一。
//   1：姓名、載具、ISBN、商品、單價
//   2：加上訂單編號、購買日期、付款方式、備註、數量
//   3：每一本書可以帶自己的備註（item.note），例如手動輸入的書要標「進貨無此書」
//   4：不再產生、也不寫入訂單編號（A 欄改由試算表公式計算）
//   5：購買日期連時間一起寫（yyyy/MM/dd HH:mm）；共用密鑰改成多組密碼（指令碼屬性
//      PASSWORDS），備註由這裡組：店員的備註 → 結帳：名字 → 購書金（creditNote）；
//      不再支援 item.note
//   6：購書金編號由這裡自動產生（payload 加 credit：0／100／300），寫在備註最後，
//      並回傳 voucher 給網頁大字顯示。creditNote 仍會送來，給還沒更新的版本用
//   7：payload 沒變。手機上一直開著、沒重新整理的舊網頁只會送 creditNote、不送 credit，
//      版本 6 當成 0，購書金就無聲漏掉（2026-12-25、26 各漏一單）。改成沒有 credit 時
//      從 creditNote 認出金額（creditFrom_）
//   8：payload 沒變。購書金編號中間改成贈送金額 100／300（版本 6、7 誤用消費門檻 300／600）
var API_VERSION = 8;

var TIMEZONE = 'Asia/Taipei';

// 購買日期（B 欄）的寫法，也是那一格的顯示格式。
// Utilities.formatDate 和 setNumberFormat 都看得懂這串（月份大寫 MM、分鐘小寫 mm）。
var DATE_FORMAT = 'yyyy/MM/dd HH:mm';

// 跟試算表 M 欄現有的寫法一字不差（「台灣 Pay」中間有空格），否則對不上下拉選單。
var PAYMENT_OPTIONS = ['現金', '轉帳', '刷卡', '台灣 Pay', '文化幣'];

// 購書金編號（店主 2026-12-22）：同一個試算表裡的「購書金」分頁，
// A1 = 送 100（舊書滿 300）下一個可用的流水號，B1 = 送 300（舊書滿 600）的。用掉就加一。
// 編號 = 台北日期 yyyyMMdd 的後五碼 + 贈送金額 100／300 + 流水號補滿三位，例如 61222300007。
// 中間是贈送金額，不是消費門檻（版本 6、7 誤用門檻 300／600）。以購書金分頁上店長的編號為準。
var VOUCHER_SHEET_GID = 826595016;
var VOUCHER_TIERS = {
  100: { code: '100', cell: 'A1' },
  300: { code: '300', cell: 'B1' }
};


function props_() {
  return PropertiesService.getScriptProperties();
}

function spreadsheetId_() {
  var id = String(props_().getProperty('SPREADSHEET_ID') || '').trim();
  if (!id) throw new Error('尚未設定指令碼屬性 SPREADSHEET_ID');
  return id;
}

/**
 * 密碼比對前的整理：全形半形統一、轉小寫、去掉空白、連字號與看不見的字元。
 * 所以大小寫、空白、連字號、貼上時夾帶的零寬字元都不影響，中文密碼也能用。
 * 網頁（src/vault.ts 的 normalizePassword）與 tools/make-access.mjs 用同一個規則，三邊要一起改。
 */
function normalizePassword_(raw) {
  return String(raw || '').normalize('NFKC').toLowerCase().replace(/[\s\u200B-\u200D\u2060\uFEFF-]/g, '');
}

/** 指令碼屬性 PASSWORDS，整理成 { 整理過的密碼: 名字 }。 */
function passwords_() {
  var raw = props_().getProperty('PASSWORDS');
  if (!raw) throw new Error('尚未設定指令碼屬性 PASSWORDS');
  var parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error('指令碼屬性 PASSWORDS 不是正確的 JSON');
  }
  var out = {};
  Object.keys(parsed).forEach(function (pw) {
    var key = normalizePassword_(pw);
    if (key) out[key] = String(parsed[pw] || '').trim() || '（沒有名字）';
  });
  if (!Object.keys(out).length) throw new Error('指令碼屬性 PASSWORDS 是空的');
  return out;
}

/** 密碼對的話回傳對應的名字，不對就丟「密碼不符」。 */
function checkPassword_(provided) {
  var key = normalizePassword_(provided);
  var list = passwords_();
  if (!key || !Object.prototype.hasOwnProperty.call(list, key)) throw new Error('密碼不符');
  return list[key];
}

var spreadsheet_ = null;

/** 同一次請求只開一次試算表（結帳分頁、購書金分頁都在裡面） */
function getSheetByGid_(gid) {
  if (!spreadsheet_) spreadsheet_ = SpreadsheetApp.openById(spreadsheetId_());
  var sheets = spreadsheet_.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getSheetId() === gid) return sheets[i];
  }
  throw new Error('找不到 gid 為 ' + gid + ' 的分頁');
}

function getSheet_() {
  return getSheetByGid_(SHEET_GID);
}

/**
 * 找出可以寫入的列號。
 *
 * 不能用 getLastRow() + 1：這張表第 4 行以後已經預填了訂單編號、購買日期、數量、
 * 付款方式等公式與值，getLastRow() 會指到一百多列之後，把前面整片空白跳過去。
 * 判斷標準是「ISBN 與商品兩欄都空白」——跟店主平常看這張表的方式一致。
 */
function findWritableRows_(sheet, count) {
  var lastRow = Math.max(sheet.getLastRow(), HEADER_ROW);
  var rows = [];

  if (lastRow >= FIRST_DATA_ROW) {
    var height = lastRow - FIRST_DATA_ROW + 1;
    // F、G 相鄰，一次讀完（COL_ITEM = COL_ISBN + 1）
    var cells = sheet.getRange(FIRST_DATA_ROW, COL_ISBN, height, 2).getValues();

    for (var i = 0; i < height && rows.length < count; i++) {
      var hasIsbn = String(cells[i][0]).trim() !== '';
      var hasItem = String(cells[i][1]).trim() !== '';
      if (!hasIsbn && !hasItem) rows.push(FIRST_DATA_ROW + i);
    }
  }

  // 預留的空白列用完了就接在表格最後面，不要因此拒絕這一單
  var appendAt = Math.max(lastRow + 1, FIRST_DATA_ROW);
  while (rows.length < count) {
    rows.push(appendAt++);
  }

  return rows;
}

/**
 * 寫值會蓋掉該格的公式。一般的逐列公式只影響寫到的那幾列，沒關係；但如果那一欄是
 * 從上方某格用 ARRAYFORMULA 整片展開的，在中間寫值會讓整欄變成 #REF!。
 * 唯讀的 CSV 看不出公式，所以寫之前檢查，有就整單拒絕、不冒險。
 */
function assertNoArrayFormula_(sheet, cols, untilRow) {
  // 展開的範圍只會往下蓋，所以只要看到要寫的最後一列為止；沒給就看整張表
  var lastRow = Math.min(sheet.getLastRow(), untilRow || Infinity);
  if (lastRow < FIRST_DATA_ROW) return;
  var height = lastRow - FIRST_DATA_ROW + 1;
  // 一次讀完涵蓋這幾欄的整塊，而不是每欄各叫一次（每次呼叫都要等試算表回應）
  var first = Math.min.apply(null, cols);
  var width = Math.max.apply(null, cols) - first + 1;
  var formulas = sheet.getRange(FIRST_DATA_ROW, first, height, width).getFormulas();
  for (var c = 0; c < cols.length; c++) {
    for (var i = 0; i < height; i++) {
      if (/ARRAYFORMULA/i.test(formulas[i][cols[c] - first])) {
        throw new Error('第 ' + columnLetter_(cols[c]) + ' 欄第 ' + (FIRST_DATA_ROW + i) +
          ' 列是 ARRAYFORMULA，寫進去會讓整欄壞掉，這一單沒有寫入。');
      }
    }
  }
}

// 會寫值、可能原本有公式的欄位。寫入前與 testConnection() 都檢查這幾欄。
var WRITTEN_FORMULA_COLS = [COL_DATE, COL_QTY, COL_PAYMENT, COL_NOTE];

function columnLetter_(col) {
  return String.fromCharCode(64 + col);
}

/**
 * 寫入一段純文字。用 RichTextValue 寫，Google 一定把它當成文字，不會當成公式：
 * 姓名或商品名稱打成「=IMPORTXML(…)」也只會原樣顯示（公式注入）。setValue 遇到 = 開頭的
 * 字串會變成公式，光設 '@' 格式不保證擋得住。格式也設成純文字，之後手動改那一格也一樣。
 */
function writeText_(range, text) {
  text = String(text || '');
  range.setNumberFormat('@');
  if (!text) return;
  range.setRichTextValue(richText_(text));
}

function richText_(text) {
  return SpreadsheetApp.newRichTextValue().setText(String(text || '')).build();
}

/**
 * writeText_ 的整塊版：同一個規則（'@' 格式 + RichTextValue），一次寫一整塊。
 * texts 是二維陣列，跟 range 一樣大。
 */
function writeTexts_(range, texts) {
  var hasEmpty = texts.some(function (row) { return row.some(function (t) { return !String(t || ''); }); });
  if (hasEmpty) {
    // 空字串跟 writeText_ 一樣只設格式、不寫值（例如手打的書沒有 ISBN）。少見，就逐格寫。
    for (var i = 0; i < texts.length; i++) {
      for (var j = 0; j < texts[i].length; j++) writeText_(range.getCell(i + 1, j + 1), texts[i][j]);
    }
    return;
  }
  range.setNumberFormat('@');
  range.setRichTextValues(texts.map(function (row) { return row.map(richText_); }));
}

/** 把列號分成連續的幾段：[3,4,5,9] → [[3,4,5],[9]]。一段可以一次寫完。 */
function contiguousRuns_(rows) {
  var runs = [];
  for (var i = 0; i < rows.length; i++) {
    var last = runs[runs.length - 1];
    if (last && rows[i] === last.start + last.indexes.length) last.indexes.push(i);
    else runs.push({ start: rows[i], indexes: [i] });
  }
  return runs;
}

/**
 * 讀出這一級距下一個可用的流水號。不在這裡加一：整單寫完才加（commitVoucher_），
 * 寫到一半失敗的單不會用掉號碼。呼叫的人要握著 LockService 的鎖，兩台結帳機才不會拿到同一號。
 *
 * 讀不到（分頁不見、格子不是正整數）就回傳 error，不擋這一單：賣出去的書要先記到帳，
 * 編號照以前一樣讓店長手動補。
 */
function peekVoucher_(credit, now) {
  var tier = VOUCHER_TIERS[credit];
  if (!tier) return null;
  try {
    var cell = getSheetByGid_(VOUCHER_SHEET_GID).getRange(tier.cell);
    var raw = cell.getValue();
    var serial = Number(raw);
    // 空白格 Number('') 會是 0，不能當成流水號 0 發出去
    if (String(raw).trim() === '' || !(serial >= 0 && Math.floor(serial) === serial)) {
      return { error: '購書金分頁 ' + tier.cell + ' 不是流水號（' + cell.getDisplayValue() + '），這一單的購書金編號請店長手動補。' };
    }
    var day = Utilities.formatDate(now, TIMEZONE, 'yyyyMMdd').slice(-5);
    var padded = ('000' + serial).slice(-Math.max(3, String(serial).length));
    return { cell: cell, serial: serial, number: day + tier.code + padded };
  } catch (err) {
    return { error: '讀不到購書金流水號（' + (err && err.message || err) + '），這一單的購書金編號請店長手動補。' };
  }
}

function commitVoucher_(voucher) {
  voucher.cell.setValue(voucher.serial + 1);
}

function appendOrder_(order) {
  var items = order.items;
  if (!items || !items.length) throw new Error('沒有要寫入的書');
  if (items.length > MAX_ITEMS) throw new Error('一次最多 ' + MAX_ITEMS + ' 本');
  if (PAYMENT_OPTIONS.indexOf(order.payment) < 0) {
    throw new Error('付款方式不在選項裡：' + order.payment);
  }
  // 數量先全部檢查完才開始寫，任何一本不合法就整單不寫，不會只寫一半
  var quantities = [];
  for (var q = 0; q < items.length; q++) {
    // 沒帶數量的是還沒更新的前端，當作 1 本
    var raw = items[q].quantity === undefined ? 1 : items[q].quantity;
    var qty = Number(raw);
    if (!(qty >= 1 && qty <= MAX_QUANTITY && Math.floor(qty) === qty)) {
      throw new Error('數量要是 1 到 ' + MAX_QUANTITY + ' 的整數：' + items[q].title + ' 是 ' + raw);
    }
    quantities.push(qty);
  }

  // 兩台裝置同時送單時，不鎖的話兩邊會找到同樣的空白列，後送的那單蓋掉先送的。
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw new Error('另一單正在寫入，請稍後再送一次');

  try {
    var sheet = getSheet_();

    // 連時間一起寫（店主 2026-12-15 要求），精確到分
    var now = new Date();
    var date = Utilities.formatDate(now, TIMEZONE, DATE_FORMAT);
    var rows = findWritableRows_(sheet, items.length);

    // 購書金編號要在鎖裡拿，備註才組得出來。購書金永遠放最後，店長看得到、也方便核對。
    var warnings = [];
    var voucher = peekVoucher_(order.credit, now);
    if (voucher && voucher.error) {
      warnings.push(voucher.error);
      voucher = null;
    }
    var creditText = order.credit > 0
      ? '贈 ' + order.credit + ' 元購書金編號' + (voucher ? ' ' + voucher.number : '')
      : '';
    order.note = order.noteParts.concat([creditText]).filter(function (x) { return x; }).join('；');
    assertNoArrayFormula_(sheet, WRITTEN_FORMULA_COLS, rows[rows.length - 1]);

    // 一段連續的列一次寫完，而不是一格一格寫：一格一次呼叫的話一本書就要十幾次，
    // 書一多就要等很久，iPhone 那頭可能先放棄。寫法規則不變：
    // - 日期、姓名、載具、付款方式、備註都屬於整單，每一列都填，店主看任何一列都知道是哪一單。
    // - 購買日期用字串寫，Google 會跟手打一樣認成日期時間。格式也一起設：
    //   那一欄原本若是「只顯示日期」的格式，時間會存進去卻看不到。
    // - 文字欄位一律寫成純文字（writeTexts_）：姓名、商品、備註 = 開頭不會變成公式；
    //   載具以 / 開頭不會變 #ERROR!；13 位數的 ISBN 不會變成 9.78986E+12。
    // - 沒有載具就不碰 D 欄；單價不合法就不寫那一格 I（跟以前一樣）。
    var runs = contiguousRuns_(rows);
    for (var r = 0; r < runs.length; r++) {
      var start = runs[r].start;
      var idx = runs[r].indexes;
      var n = idx.length;
      var each = function (fn) { return idx.map(function (i) { return [fn(items[i], i)]; }); };

      sheet.getRange(start, COL_DATE, n, 1).setNumberFormat(DATE_FORMAT)
        .setValues(each(function () { return date; }));

      if (order.carrier) {
        writeTexts_(sheet.getRange(start, COL_NAME, n, 2),
          idx.map(function () { return [order.name, order.carrier]; }));
      } else {
        writeTexts_(sheet.getRange(start, COL_NAME, n, 1), each(function () { return order.name; }));
      }

      writeTexts_(sheet.getRange(start, COL_ISBN, n, 2),
        idx.map(function (i) { return [items[i].isbn, items[i].title]; }));

      sheet.getRange(start, COL_QTY, n, 1).setValues(each(function (_, i) { return quantities[i]; }));

      var prices = idx.map(function (i) { return Number(items[i].price); });
      var allValid = prices.every(function (p) { return isFinite(p) && p > 0; });
      if (allValid) {
        sheet.getRange(start, COL_PRICE, n, 1).setValues(prices.map(function (p) { return [p]; }));
      } else {
        prices.forEach(function (p, k) {
          if (isFinite(p) && p > 0) sheet.getRange(start + k, COL_PRICE).setValue(p);
        });
      }

      sheet.getRange(start, COL_PAYMENT, n, 1).setValues(each(function () { return order.payment; }));

      // 整單同一個備註
      if (order.note) writeTexts_(sheet.getRange(start, COL_NOTE, n, 1), each(function () { return order.note; }));
    }

    // 書都寫進去了才把流水號加一
    if (voucher) commitVoucher_(voucher);

    SpreadsheetApp.flush();
    return { rows: rows, date: date, note: order.note, voucher: voucher ? voucher.number : '', warnings: warnings };
  } finally {
    lock.releaseLock();
  }
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * 這一單送多少購書金。舊網頁（2026-12-22 以前載入、一直沒重新整理）沒有 credit 這個欄位，
 * 只有 creditNote「贈 100 元購書金編號」，從那裡認出金額。
 */
function creditFrom_(data) {
  if (data.credit !== undefined && data.credit !== null) return Number(data.credit);
  var match = /贈\s*(\d+)\s*元/.exec(String(data.creditNote || ''));
  return match ? Number(match[1]) : 0;
}

function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    var cashier = checkPassword_(data.secret);

    var name = String(data.name || '').trim();
    if (!name) throw new Error('缺少購買人姓名');

    // 結帳人由這裡依密碼寫，網頁沒辦法冒充別人。購書金（含編號）在 appendOrder_ 的鎖裡
    // 接在最後面。店員的備註先截短，確保購書金那段一定寫得進去。
    var credit = creditFrom_(data);
    if (credit !== 0 && !VOUCHER_TIERS[credit]) throw new Error('購書金金額不對：' + data.credit);

    var result = appendOrder_({
      name: name,
      carrier: String(data.carrier || '').trim(),
      payment: String(data.payment || '').trim(),
      noteParts: [String(data.note || '').trim().slice(0, 400), '結帳：' + cashier],
      credit: credit,
      items: data.items
    });
    return json_({
      status: 'ok',
      rows: result.rows,
      count: result.rows.length,
      date: result.date,
      note: result.note,
      voucher: result.voucher,
      warnings: result.warnings,
      cashier: cashier,
      apiVersion: API_VERSION
    });
  } catch (err) {
    return json_({ status: 'error', message: String(err && err.message || err) });
  }
}

/**
 * 結帳器的「測試連線」用這個確認網址、密碼與權限都正常。
 * 純讀取，不寫入任何東西，也不回傳試算表的內容。
 *
 * 結帳器登入時也用這個確認密碼，並拿回對應的名字顯示在畫面上。
 */
function doGet(e) {
  var provided = e && e.parameter && e.parameter.secret;
  try {
    if (!provided) {
      return json_({ status: 'error', apiVersion: API_VERSION,
        message: '網址是通的（腳本版本 ' + API_VERSION + '）。用瀏覽器直接開沒有帶密碼，所以不能寫入；請改用結帳器的登入畫面。' });
    }
    var cashier = checkPassword_(provided);

    var sheet = getSheet_();
    var rows = findWritableRows_(sheet, 1);
    return json_({ status: 'ok', sheet: sheet.getName(), nextRow: rows[0], cashier: cashier, apiVersion: API_VERSION });
  } catch (err) {
    return json_({ status: 'error', message: String(err && err.message || err), apiVersion: API_VERSION });
  }
}

/**
 * 部署前在編輯器裡跑這個，確認設定與權限。
 *
 * 這是唯讀的：只回報找不找得到分頁、下一單會寫在第幾列。
 * 以前這裡是 testAppend()，會真的寫一列測試資料進正式表再要人自己刪掉——
 * 拿正式的銷售紀錄當測試場地不是好主意，已經移除。
 * 真的要驗寫入的話，複製一份試算表、把指令碼屬性 SPREADSHEET_ID 暫時指過去測。
 */
function testConnection() {
  var sheet = getSheet_();
  var rows = findWritableRows_(sheet, 3);
  Logger.log('腳本版本：' + API_VERSION);
  Logger.log('分頁：' + sheet.getName());
  Logger.log('接下來三本會寫在第 ' + rows.join('、') + ' 列');
  // 只印名字，不印密碼
  var list = passwords_();
  var names = Object.keys(list).map(function (k) { return list[k]; });
  Logger.log('密碼 ' + names.length + ' 組：' + names.join('、'));

  // 會被覆寫的欄位現在是不是公式，寫之前先讓店主知道
  var cols = WRITTEN_FORMULA_COLS;
  for (var c = 0; c < cols.length; c++) {
    var f = sheet.getRange(rows[0], cols[c]).getFormula();
    Logger.log(columnLetter_(cols[c]) + rows[0] + '：' + (f ? '公式 ' + f : '不是公式'));
  }
  try {
    assertNoArrayFormula_(sheet, cols);
    Logger.log('沒有 ARRAYFORMULA，可以安全寫入');
  } catch (err) {
    Logger.log('⚠️ ' + err.message);
  }

  // 購書金流水號：只讀，不加一
  [100, 300].forEach(function (credit) {
    var v = peekVoucher_(credit, new Date());
    Logger.log('送 ' + credit + ' 的購書金：' + (v.error ? '⚠️ ' + v.error : '下一個編號 ' + v.number + '（' + VOUCHER_TIERS[credit].cell + '）'));
  });
  Logger.log('（唯讀測試，沒有寫入任何資料）');
}
