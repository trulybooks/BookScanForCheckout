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
var API_VERSION = 5;

var TIMEZONE = 'Asia/Taipei';

// 購買日期（B 欄）的寫法，也是那一格的顯示格式。
// Utilities.formatDate 和 setNumberFormat 都看得懂這串（月份大寫 MM、分鐘小寫 mm）。
var DATE_FORMAT = 'yyyy/MM/dd HH:mm';

// 跟試算表 M 欄現有的寫法一字不差（「台灣 Pay」中間有空格），否則對不上下拉選單。
var PAYMENT_OPTIONS = ['現金', '轉帳', '刷卡', '台灣 Pay', '文化幣'];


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

function getSheet_() {
  var sheets = SpreadsheetApp.openById(spreadsheetId_()).getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getSheetId() === SHEET_GID) return sheets[i];
  }
  throw new Error('找不到 gid 為 ' + SHEET_GID + ' 的分頁');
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
    var isbns = sheet.getRange(FIRST_DATA_ROW, COL_ISBN, height, 1).getValues();
    var items = sheet.getRange(FIRST_DATA_ROW, COL_ITEM, height, 1).getValues();

    for (var i = 0; i < height && rows.length < count; i++) {
      var hasIsbn = String(isbns[i][0]).trim() !== '';
      var hasItem = String(items[i][0]).trim() !== '';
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
function assertNoArrayFormula_(sheet, cols) {
  var lastRow = sheet.getLastRow();
  if (lastRow < FIRST_DATA_ROW) return;
  var height = lastRow - FIRST_DATA_ROW + 1;
  for (var c = 0; c < cols.length; c++) {
    var formulas = sheet.getRange(FIRST_DATA_ROW, cols[c], height, 1).getFormulas();
    for (var i = 0; i < height; i++) {
      if (/ARRAYFORMULA/i.test(formulas[i][0])) {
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
  range.setRichTextValue(SpreadsheetApp.newRichTextValue().setText(text).build());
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
    assertNoArrayFormula_(sheet, WRITTEN_FORMULA_COLS);

    // 連時間一起寫（店主 2026-12-15 要求），精確到分
    var date = Utilities.formatDate(new Date(), TIMEZONE, DATE_FORMAT);
    var rows = findWritableRows_(sheet, items.length);

    for (var i = 0; i < items.length; i++) {
      var row = rows[i];
      var item = items[i];

      // 日期、姓名、載具、付款方式、備註都屬於整單，每一列都填，
      // 店主看任何一列都知道這是哪一單。
      // 用字串寫入，Google 會跟手打一樣把它認成日期時間。格式也一起設：
      // 那一欄原本若是「只顯示日期」的格式，時間會存進去卻看不到
      sheet.getRange(row, COL_DATE).setNumberFormat(DATE_FORMAT).setValue(date);
      // 文字欄位一律用 writeText_ 寫成純文字：
      // - 姓名、商品名稱、備註：= 開頭不會被當成公式執行
      // - 載具：以 / 開頭，不是純文字的話 Google 會噴 #ERROR!
      // - ISBN／品號：不是純文字的話 13 位數字會變成 9.78986E+12
      writeText_(sheet.getRange(row, COL_NAME), order.name);
      if (order.carrier) writeText_(sheet.getRange(row, COL_CARRIER), order.carrier);
      writeText_(sheet.getRange(row, COL_ISBN), item.isbn);
      writeText_(sheet.getRange(row, COL_ITEM), item.title);
      sheet.getRange(row, COL_QTY).setValue(quantities[i]);

      var price = Number(item.price);
      if (isFinite(price) && price > 0) {
        sheet.getRange(row, COL_PRICE).setValue(price);
      }

      sheet.getRange(row, COL_PAYMENT).setValue(order.payment);

      // 整單同一個備註
      if (order.note) writeText_(sheet.getRange(row, COL_NOTE), order.note);
    }

    SpreadsheetApp.flush();
    return { rows: rows, date: date, note: order.note };
  } finally {
    lock.releaseLock();
  }
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents);
    var cashier = checkPassword_(data.secret);

    var name = String(data.name || '').trim();
    if (!name) throw new Error('缺少購買人姓名');

    // 結帳人由這裡依密碼寫，網頁沒辦法冒充別人。購書金永遠放最後，店長接著打編號。
    // 店員的備註先截短，確保購書金那段一定寫得進去。
    var note = [
      String(data.note || '').trim().slice(0, 400),
      '結帳：' + cashier,
      String(data.creditNote || '').trim().slice(0, 50)
    ].filter(function (x) { return x; }).join('；');

    var result = appendOrder_({
      name: name,
      carrier: String(data.carrier || '').trim(),
      payment: String(data.payment || '').trim(),
      note: note,
      items: data.items
    });
    return json_({
      status: 'ok',
      rows: result.rows,
      count: result.rows.length,
      date: result.date,
      note: result.note,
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
  Logger.log('（唯讀測試，沒有寫入任何資料）');
}
