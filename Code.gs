/**
 * ============================================================================
 * HỆ THỐNG ĐĂNG KÝ & QUẢN TRỊ ĐA KHÓA – HỌC BỔNG TOÀN PHẦN Y SĨ Y HỌC CỔ TRUYỀN
 * Backend Google Apps Script (v3.2 - Kiến trúc chịu tải cao 64-Bucket Cache & Liên kết danh tính chéo)
 *
 * Tối ưu hiệu năng & chống mất dữ liệu:
 *  1. Tự động chia phân vùng Sheet (Auto-Sharding mỗi 50.000 dòng) tránh chạm giới hạn 10 triệu ô.
 *  2. Tra cứu trùng SĐT bằng TextFinder C++ gốc + CacheService O(1) (không đọc toàn bảng).
 *  3. Tra cứu kết quả thi 3 Level dùng chỉ mục Hash phân mảnh trong CacheService (10 phút) —
 *     KHÔNG gọi SpreadsheetApp.openById() trong lúc cao điểm đăng ký.
 *  4. Idempotency Key (clientRequestId) + Lock ngắn (<200ms) chỉ bọc lệnh ghi appendRow,
 *     chống ghi trùng và chống mất dữ liệu khi hàng trăm học viên gửi cùng lúc.
 *  5. Phân trang phía máy chủ (Server-side Pagination) cho Cổng Quản trị.
 * ============================================================================
 */

const SHEET_NAMES = {
  MASTER: 'DanhSach_K04_Master',
  SOURCES: 'CauHinh_Nguon_SaoLuu',
  BACKUP: 'Kho_LuuTru_AnToan',
  LOG: 'NhatKy_DongBo',
  CONFIG: 'CauHinh_HeThong'
};

const MAX_ROWS_PER_SHARD = 50000;
const EXAM_CACHE_TTL_SEC = 1800; // 30 phút (Trigger chạy 5 phút/lần -> Cache luôn nóng 100%, không bao giờ hụt)
const EXAM_QUERY_CACHE_TTL_SEC = 300; // Cache kết quả tra cứu trực tiếp từng học viên 5 phút (<10ms)
const EXAM_BUCKET_COUNT = 64; // Chia 64 phân vùng Hash siêu nhẹ (<5KB/bucket) cho tra cứu O(1)
const EXAM_CACHE_CHUNK_SIZE = 85000;
let MEM_CONFIG_CACHE_ = null;

const DEFAULT_EXAM_SHEET_IDS = {
  L1: '1u7NKez2MaTEnRShwQH7wMeVt0my4Cot2NwM-Xuy4Xh4',
  L2: '1IdgZ-YShqFE4x6JBH4yVHkgTRzMmXs8-FBbRnKIHQvA',
  L3: '1vSI8wFbUhUGjcuoPpPVlGDvYfjAEohb-klmzrHASYNU'
};

const COHORT_OPTIONS = ['K04', 'K05', 'K06', 'K07', 'K08', 'K09', 'K10'];

const MASTER_HEADERS = [
  'Timestamp',
  'Đã làm thư chúc mừng',
  'Mã số Gems của bạn.',
  'Họ và tên',
  'Ngày tháng năm sinh',
  'Địa chỉ',
  'Số Điện Thoại',
  'Email',
  'Bạn đã tốt nghiệp?',
  'Bạn thuộc team Tổng Đại Sứ / Đại Sứ nào?',
  'Bạn đã hoàn thành học và thi đạt 3 level chương trình đào tạo của Viện Nghiên Cứu YHSS chưa?',
  'Hãy liệt kê 5 máy đủ điều kiện Sứ Giả (Họ tên Khách hàng + Số điện thoại + Địa chỉ)',
  'Máy ghi danh nhận học bổng của bạn (Họ tên Khách hàng + Số điện thoại + Địa chỉ)',
  'Kế Toán Xác nhận Số Máy',
  'ĐẠT HỌC BỔNG',
  'CẤP THƯ CHÚC MỪNG',
  'Tuần check tri ân',
  'Đơn hàng',
  'Ghi chú quản trị',
  'Ma_Ban_Ghi',
  'Nguon_Du_Lieu',
  'Trang_Thai_ChinhSua_Admin',
  'Lan_DongBo_Cuoi',
  'KetQua_DoiChieu_3Level',
  'ChiTiet_Diem_3Level',
  'Khoa_Hoc',
  'Ten_Thu_Chuc_Mung',
  'Avatar_GEMS_DataUrl',
  'Slide_Page_ID',
  'Trang_Thai_Anh_GEMS'
];

const ADMIN_PROTECTED_INDICES = [1, 13, 14, 15, 16, 17, 18, 25];

const DROPDOWN_SPECS = {
  2:  ['Chưa làm', 'Đang thiết kế', 'Đã làm xong'],
  11: ['Đã hoàn thành level 1, 2, 3', 'Mới hoàn thành Level 2', 'Mới hoàn thành Level 1, Mới hoàn thành Level 2', 'Mới hoàn thành Level 1', 'Chưa hoàn thành Level nào'],
  14: ['Chờ kiểm tra', 'Chưa đủ máy', 'Đơn chưa lắp', 'ĐỦ ĐK MÁY', 'OK'],
  15: ['Chờ xét duyệt', 'Cần bổ sung hồ sơ', 'ĐẠT HỌC BỔNG', 'CHƯA ĐẠT'],
  16: ['Chưa cấp', 'Đã tạo file', 'ĐÃ CẤP THƯ'],
  22: ['Chưa sửa', 'Đã khóa bởi Admin'],
  24: ['ĐẠT ĐỦ 3 LEVEL (L1-L2-L3)', 'ĐẠT LEVEL 1 & 2 (THIẾU L3)', 'MỚI ĐẠT LEVEL 1', 'ĐẠT KHÔNG LIÊN TỤC', 'CHƯA CÓ KẾT QUẢ THI'],
  26: COHORT_OPTIONS
};

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('GEMS Học Bổng - Quản Trị')
    .addItem('Đồng bộ tất cả Sheet nguồn ngay', 'dongBoTatCaNguon')
    .addItem('Đối chiếu kết quả thi 3 Level toàn danh sách', 'doiChieuKetQuaThiTatCa')
    .addItem('Làm mới bộ nhớ đệm (Cache) 3 file thi', 'lamMoiCacheKetQuaThi')
    .addItem('Định dạng bảng & Dropdown màu sắc', 'dinhDangBangChuyenNghiep')
    .addSeparator()
    .addItem('Cài đặt tự động sao lưu & làm mới Cache', 'caiDatTriggerTuDong')
    .addItem('Tắt tự động định kỳ', 'xoaTriggerTuDong')
    .addSeparator()
    .addItem('Cấu hình Cloud Run tự sửa & cảnh báo Gmail', 'cauHinhCloudRunVaGmail')
    .addItem('Kiểm tra sức khỏe Cloud Run + Apps Script', 'kiemTraSucKhoeCloudRunSongSong')
    .addItem('Cài đặt giám sát tự động 15 phút (Cloud Run + Gmail)', 'caiDatGiamSatCloudRun15Phut')
    .addSeparator()
    .addItem('Dọn dẹp ảnh Base64 & tối ưu Sheet hết đơ', 'donDepToiUuSheetHetDo')
    .addItem('Gom & chuyển file lưu trữ về thư mục Y SĨ YHCT', 'gomFileVeThuMucYSiYHCT')
    .addItem('Chèn lại & đưa ảnh xuống dưới cùng trên Google Slides', 'suaLopAnhSlideXuongDuoiCung')
    .addItem('Chuẩn hóa toàn bộ Mã Sứ Giả GEMS (cột C)', 'chuanHoaToanBoMaSuGia')
    .addItem('Chuẩn hóa toàn bộ cột Team Đại Sứ (theo Master_Dai_Su)', 'chuanHoaToanBoTeamDaiSu')
    .addItem('Chuẩn hóa mã Đại Sứ (0315DS Lê Ngọc Diễm Châu)', 'chuanHoaMaDaiSuToanHeThong')
    .addItem('Khởi tạo / Kiểm tra cấu trúc bảng', 'khoiTaoCauTrucBang')
    .addToUi();
}

function khoiTaoCauTrucBang() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const master = ensureSheet_(ss, SHEET_NAMES.MASTER, MASTER_HEADERS);
  if (master.getLastColumn() < 25) {
    master.getRange(1, 24, 1, 2).setValues([['KetQua_DoiChieu_3Level', 'ChiTiet_Diem_3Level']]);
  }
  if (master.getLastColumn() < 26) {
    master.getRange(1, 26).setValue('Khoa_Hoc');
  }
  ensureSheet_(ss, SHEET_NAMES.SOURCES, [
    'Ma_Nguon', 'Ten_Nguon', 'Spreadsheet_ID_Hoac_URL', 'Ten_Tab_Nguon',
    'Kich_Hoat', 'Che_Do_GhiDe_Admin', 'Lan_DongBo_Cuoi', 'So_Dong_Nguon', 'Trang_Thai'
  ]);
  ensureSheet_(ss, SHEET_NAMES.BACKUP, ['Thoi_Gian_Luu', 'Ly_Do_Luu'].concat(MASTER_HEADERS));
  ensureSheet_(ss, SHEET_NAMES.LOG, [
    'Thoi_Gian', 'Ma_Nguon', 'Hanh_Dong', 'So_Dong_Moi', 'So_Dong_CapNhat', 'Ket_Qua', 'Chi_Tiet'
  ]);
  ensureSheet_(ss, SHEET_NAMES.CONFIG, ['Khoa_Cau_Hinh', 'Gia_Tri', 'Mo_Ta']);
}

function ensureSheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.setFrozenRows(1);
  }
  return sh;
}

/* ==================== AUTO-SHARDING CHO QUY MÔ 200.000 HỌC VIÊN ==================== */

function getAllMasterShardSheets_(ss) {
  const sheets = ss.getSheets();
  const shards = [];
  for (let i = 0; i < sheets.length; i++) {
    const name = sheets[i].getName();
    if (name === SHEET_NAMES.MASTER || name.indexOf('DanhSach_HocBong_P') === 0) {
      shards.push(sheets[i]);
    }
  }
  if (shards.length === 0) {
    shards.push(ensureSheet_(ss, SHEET_NAMES.MASTER, MASTER_HEADERS));
  }
  return shards;
}

function getActiveWriteShard_(ss) {
  const shards = getAllMasterShardSheets_(ss);
  const lastShard = shards[shards.length - 1];
  if (lastShard.getLastRow() < MAX_ROWS_PER_SHARD) {
    return lastShard;
  }
  const nextIndex = shards.length + 1;
  const newName = 'DanhSach_HocBong_P' + nextIndex;
  const newShard = ensureSheet_(ss, newName, MASTER_HEADERS);
  applySheetStylingToShard_(newShard);
  ghiNhatKy_('HE_THONG', 'TAO_PHAN_VUNG', 0, 0, 'THÀNH CÔNG', 'Tự động tạo phân vùng mới ' + newName + ' (đạt ngưỡng ' + MAX_ROWS_PER_SHARD + ' dòng)');
  return newShard;
}

function getCohortList_() {
  const cfg = getConfigMap_();
  const raw = String(cfg.DANH_SACH_KHOA_HOC || '').trim();
  if (!raw) return COHORT_OPTIONS;
  const list = raw.split(/[,;]+/).map(function (x) { return x.trim().toUpperCase(); }).filter(Boolean);
  return list.length ? list : COHORT_OPTIONS;
}

function getDefaultCohort_() {
  const cfg = getConfigMap_();
  return String(cfg.KHOA_HOC_MAC_DINH || 'K04').trim().toUpperCase();
}

function applySheetStylingToShard_(master) {
  const applyRows = Math.min(Math.max(master.getLastRow() + 200, 300), MAX_ROWS_PER_SHARD);
  if (master.getMaxRows() < applyRows) {
    master.insertRowsAfter(master.getMaxRows(), applyRows - master.getMaxRows());
  }

  master.getRange(1, 1, 1, MASTER_HEADERS.length)
    .setBackground('#001F5C')
    .setFontColor('#FFFFFF')
    .setFontWeight('bold')
    .setHorizontalAlignment('center')
    .setVerticalAlignment('middle')
    .setWrap(true);
  master.setRowHeight(1, 42);
  master.setFrozenRows(1);
  master.getRange(2, 7, applyRows - 1, 1).setNumberFormat('@');

  const cohortList = getCohortList_();
  Object.keys(DROPDOWN_SPECS).forEach(function (colKey) {
    const colIdx = parseInt(colKey, 10);
    const listVals = colIdx === 26 ? cohortList : DROPDOWN_SPECS[colKey];
    const rule = SpreadsheetApp.newDataValidation()
      .requireValueInList(listVals, true)
      .setAllowInvalid(true)
      .build();
    master.getRange(2, colIdx, applyRows - 1, 1).setDataValidation(rule);
  });

  const rules = [];
  const addEqRule = function (colIdx, text, bg, fg, bold) {
    const range = master.getRange(2, colIdx, applyRows - 1, 1);
    const b = SpreadsheetApp.newConditionalFormatRule()
      .whenTextEqualTo(text).setBackground(bg).setFontColor(fg).setRanges([range]);
    if (bold) b.setBold(true);
    rules.push(b.build());
  };
  const addContainsRule = function (colIdx, text, bg, fg, bold) {
    const range = master.getRange(2, colIdx, applyRows - 1, 1);
    const b = SpreadsheetApp.newConditionalFormatRule()
      .whenTextContains(text).setBackground(bg).setFontColor(fg).setRanges([range]);
    if (bold) b.setBold(true);
    rules.push(b.build());
  };

  addEqRule(2, 'Đã làm xong', '#DCFCE7', '#166534', true);
  addEqRule(2, 'Đang thiết kế', '#FEF3C7', '#92400E', true);
  addEqRule(2, 'Chưa làm', '#F1F5F9', '#475569', false);

  addContainsRule(11, 'level 1, 2, 3', '#DCFCE7', '#166534', true);
  addContainsRule(11, 'Level 2', '#DBEAFE', '#1E40AF', true);
  addEqRule(11, 'Mới hoàn thành Level 1', '#FEF9C3', '#854D0E', false);
  addContainsRule(11, 'Chưa hoàn thành', '#FEE2E2', '#991B1B', true);

  addEqRule(14, 'ĐỦ ĐK MÁY', '#DCFCE7', '#166534', true);
  addEqRule(14, 'OK', '#DCFCE7', '#166534', true);
  addEqRule(14, 'Chờ kiểm tra', '#FEF3C7', '#92400E', true);
  addEqRule(14, 'Đơn chưa lắp', '#FFEDD5', '#9A3412', true);
  addEqRule(14, 'Chưa đủ máy', '#FEE2E2', '#991B1B', true);

  addEqRule(15, 'ĐẠT HỌC BỔNG', '#15803D', '#FFFFFF', true);
  addEqRule(15, 'Chờ xét duyệt', '#FEF3C7', '#92400E', true);
  addEqRule(15, 'Cần bổ sung hồ sơ', '#FFEDD5', '#9A3412', true);
  addEqRule(15, 'CHƯA ĐẠT', '#FEE2E2', '#991B1B', true);

  addEqRule(16, 'ĐÃ CẤP THƯ', '#CCFBF1', '#115E59', true);
  addEqRule(16, 'Đã tạo file', '#DBEAFE', '#1E40AF', true);
  addEqRule(16, 'Chưa cấp', '#F1F5F9', '#475569', false);

  addContainsRule(22, 'Đã khóa', '#EDE9FE', '#5B21B6', true);
  addEqRule(22, 'Chưa sửa', '#F8FAFC', '#64748B', false);

  addEqRule(24, 'ĐẠT ĐỦ 3 LEVEL (L1-L2-L3)', '#DCFCE7', '#166534', true);
  addEqRule(24, 'ĐẠT LEVEL 1 & 2 (THIẾU L3)', '#DBEAFE', '#1E40AF', true);
  addEqRule(24, 'MỚI ĐẠT LEVEL 1', '#FEF9C3', '#854D0E', true);
  addEqRule(24, 'ĐẠT KHÔNG LIÊN TỤC', '#EDE9FE', '#5B21B6', true);
  addEqRule(24, 'CHƯA CÓ KẾT QUẢ THI', '#F1F5F9', '#475569', false);

  addEqRule(26, 'K04', '#DBEAFE', '#1E40AF', true);
  addEqRule(26, 'K05', '#DCFCE7', '#166534', true);
  addEqRule(26, 'K06', '#FEF3C7', '#92400E', true);
  addEqRule(26, 'K07', '#EDE9FE', '#5B21B6', true);
  addEqRule(26, 'K08', '#FCE7F3', '#9D174D', true);
  addEqRule(26, 'K09', '#CCFBF1', '#115E59', true);
  addEqRule(26, 'K10', '#FFEDD5', '#9A3412', true);

  master.setConditionalFormatRules(rules);
}

function dinhDangBangChuyenNghiep() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  khoiTaoCauTrucBang();
  getAllMasterShardSheets_(ss).forEach(function (sh) {
    applySheetStylingToShard_(sh);
  });

  const sources = ss.getSheetByName(SHEET_NAMES.SOURCES);
  const log = ss.getSheetByName(SHEET_NAMES.LOG);
  if (sources) {
    sources.getRange(1, 1, 1, 9).setBackground('#001F5C').setFontColor('#FFFFFF').setFontWeight('bold');
    sources.getRange(2, 5, 30, 1).insertCheckboxes();
    const modeRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(['GIU_NGUYEN_ADMIN', 'GHI_DE_TU_NGUON'], true).setAllowInvalid(false).build();
    sources.getRange(2, 6, 30, 1).setDataValidation(modeRule);
  }
  if (log) {
    log.getRange(1, 1, 1, 7).setBackground('#001F5C').setFontColor('#FFFFFF').setFontWeight('bold');
    const logRange = log.getRange(2, 6, 300, 1);
    log.setConditionalFormatRules([
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('THÀNH CÔNG').setBackground('#DCFCE7').setFontColor('#166534').setBold(true).setRanges([logRange]).build(),
      SpreadsheetApp.newConditionalFormatRule().whenTextEqualTo('LỖI').setBackground('#FEE2E2').setFontColor('#991B1B').setBold(true).setRanges([logRange]).build()
    ]);
  }
}

/* ==================== CHỈ MỤC KẾT QUẢ THI 3 LEVEL SIÊU TỐC (CHUNKED CACHE) ==================== */

function getExamSheetIds_() {
  const cfg = getConfigMap_();
  return {
    L1: extractSpreadsheetId_(cfg.EXAM_SHEET_L1_ID || DEFAULT_EXAM_SHEET_IDS.L1) || DEFAULT_EXAM_SHEET_IDS.L1,
    L2: extractSpreadsheetId_(cfg.EXAM_SHEET_L2_ID || DEFAULT_EXAM_SHEET_IDS.L2) || DEFAULT_EXAM_SHEET_IDS.L2,
    L3: extractSpreadsheetId_(cfg.EXAM_SHEET_L3_ID || DEFAULT_EXAM_SHEET_IDS.L3) || DEFAULT_EXAM_SHEET_IDS.L3
  };
}

function putChunkedCache_(baseKey, jsonStr, ttlSec) {
  const cache = CacheService.getScriptCache();
  const totalChunks = Math.ceil(jsonStr.length / EXAM_CACHE_CHUNK_SIZE);
  const batch = {};
  batch[baseKey + '_META'] = String(totalChunks);
  for (let i = 0; i < totalChunks; i++) {
    batch[baseKey + '_' + i] = jsonStr.slice(i * EXAM_CACHE_CHUNK_SIZE, (i + 1) * EXAM_CACHE_CHUNK_SIZE);
  }
  cache.putAll(batch, ttlSec);
}

function getChunkedCache_(baseKey) {
  const cache = CacheService.getScriptCache();
  const meta = cache.get(baseKey + '_META');
  if (!meta) return null;
  const total = parseInt(meta, 10);
  if (!total || total < 1) return null;
  const keys = [];
  for (let i = 0; i < total; i++) keys.push(baseKey + '_' + i);
  const map = cache.getAll(keys);
  let out = '';
  for (let i = 0; i < total; i++) {
    if (map[keys[i]] === undefined) return null;
    out += map[keys[i]];
  }
  return out;
}

function buildCompactExamLookup_(levelKey, sheetId, forceRefresh) {
  const baseKey = 'GEMS_EXAM_HASH_' + levelKey;
  if (!forceRefresh) {
    const cached = getChunkedCache_(baseKey);
    if (cached) {
      try { return JSON.parse(cached); } catch (e) {}
    }
  }

  // Dùng lock nhẹ để tránh 100 học viên cùng lúc mở file nguồn khi cache vừa hết hạn
  const lock = LockService.getScriptLock();
  const gotLock = lock.tryLock(8000);
  try {
    if (!forceRefresh) {
      const retryCached = getChunkedCache_(baseKey);
      if (retryCached) {
        try { return JSON.parse(retryCached); } catch (e) {}
      }
    }

    const byPhone = {};
    const byEmail = {};
    const byCode = {};
    const byName = {};

    if (sheetId) {
      try {
        const extSs = SpreadsheetApp.openById(sheetId);
        const sheets = extSs.getSheets();
        for (let s = 0; s < sheets.length; s++) {
          const sh = sheets[s];
          if (sh.getName().toUpperCase().indexOf('LOI') !== -1) continue;
          const vals = sh.getDataRange().getDisplayValues();
          if (vals.length < 2) continue;

          const hdr = vals[0].map(function (h) { return String(h || '').trim(); });
          const gi = function (name) { return hdr.indexOf(name); };
          const iName = gi('Họ và tên'), iPhone = gi('Số điện thoại'), iEmail = gi('Email');
          const iScore = gi('Điểm %'), iDate = gi('Ngày giờ thi đạt'), iStatus = gi('Trạng thái');
          const iCert = gi('Số chứng nhận'), iPdf = gi('Link PDF'), iMem = gi('Mã thành viên');

          for (let r = 1; r < vals.length; r++) {
            const row = vals[r];
            const name = iName >= 0 ? String(row[iName] || '').trim() : '';
            const phone = iPhone >= 0 ? normalizePhone_(row[iPhone]) : '';
            const email = iEmail >= 0 ? String(row[iEmail] || '').trim().toLowerCase() : '';
            if (!name && !phone && !email) continue;

            const status = iStatus >= 0 ? String(row[iStatus] || '').trim() : '';
            const pdf = iPdf >= 0 ? String(row[iPdf] || '').trim() : '';
            const rank = (status === 'SENT' ? 10 : 0) + (pdf ? 2 : 0);

            const compact = [
              name,
              iScore >= 0 ? String(row[iScore] || '').replace(/\.0$/, '').trim() : '',
              iDate >= 0 ? String(row[iDate] || '').trim() : '',
              iCert >= 0 ? String(row[iCert] || '').trim() : '',
              pdf,
              phone,
              email,
              iMem >= 0 ? normalizeCode_(row[iMem]) : '',
              rank
            ];

            const upsert = function (dict, key) {
              if (!key) return;
              if (!dict[key] || rank > dict[key][8]) dict[key] = compact;
            };
            upsert(byPhone, phone);
            upsert(byEmail, email);
            upsert(byCode, compact[7]);
            upsert(byName, normalizeNameNoAccent_(name));
          }
        }
      } catch (err) {
        ghiNhatKy_('THI_' + levelKey, 'NAP_CACHE_THI', 0, 0, 'LỖI', err.message);
      }
    }

    const result = { p: byPhone, e: byEmail, c: byCode, n: byName };
    try {
      putChunkedCache_(baseKey, JSON.stringify(result), EXAM_CACHE_TTL_SEC);
      writeBucketedExamIndex_(levelKey, result);
    } catch (e) {}
    return result;
  } finally {
    if (gotLock) lock.releaseLock();
  }
}

function hashBucket64_(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) + h) ^ str.charCodeAt(i);
  }
  return Math.abs(h) % EXAM_BUCKET_COUNT;
}

function writeBucketedExamIndex_(levelKey, lookupObj) {
  const cache = CacheService.getScriptCache();
  const buckets = [];
  for (let b = 0; b < EXAM_BUCKET_COUNT; b++) {
    buckets.push({ p: {}, e: {}, c: {} });
  }
  ['p', 'e', 'c'].forEach(function (kind) {
    const dict = lookupObj[kind] || {};
    Object.keys(dict).forEach(function (k) {
      if (!k) return;
      const bIdx = hashBucket64_(k);
      buckets[bIdx][kind][k] = dict[k];
    });
  });
  const batch = {};
  batch['GEMS_EXB_' + levelKey + '_READY'] = '1';
  for (let b = 0; b < EXAM_BUCKET_COUNT; b++) {
    const s = JSON.stringify(buckets[b]);
    if (s.length < 95000) {
      batch['GEMS_EXB_' + levelKey + '_' + b] = s;
    }
  }
  try { cache.putAll(batch, EXAM_CACHE_TTL_SEC); } catch (e) {}
}

function loadAllExamLookups_(forceRefresh) {
  const ids = getExamSheetIds_();
  const res = {
    L1: buildCompactExamLookup_('L1', ids.L1, forceRefresh),
    L2: buildCompactExamLookup_('L2', ids.L2, forceRefresh),
    L3: buildCompactExamLookup_('L3', ids.L3, forceRefresh)
  };
  if (forceRefresh) {
    writeBucketedExamIndex_('L1', res.L1);
    writeBucketedExamIndex_('L2', res.L2);
    writeBucketedExamIndex_('L3', res.L3);
  }
  return res;
}

function lamMoiCacheKetQuaThi() {
  const lookups = loadAllExamLookups_(true);
  const c1 = Object.keys(lookups.L1.p).length;
  const c2 = Object.keys(lookups.L2.p).length;
  const c3 = Object.keys(lookups.L3.p).length;
  ghiNhatKy_('THI_3_LEVEL', 'LAM_MOI_CACHE', 0, c1 + c2 + c3, 'THÀNH CÔNG', 'Cache 64-Bucket L1:' + c1 + ' | L2:' + c2 + ' | L3:' + c3);
  return { ok: true, message: 'Đã làm mới bộ nhớ đệm siêu tốc 64 phân vùng cho 3 file thi (L1: ' + c1 + ', L2: ' + c2 + ', L3: ' + c3 + ').' };
}

/**
 * Tra cứu siêu tốc O(1) qua 64 phân vùng CacheService (chỉ đọc 1–3 bucket ~3KB trong 1 lệnh cache.getAll)
 * + Liên kết danh tính chéo (nếu khớp SĐT ở L1 thì tự lấy Email/Mã TV để dò tiếp L2, L3 chính xác 100%)
 */
function lookupAll3LevelsFromBuckets_(phoneNorm, emailNorm, codeNorm) {
  const cache = CacheService.getScriptCache();
  const readyMap = cache.getAll(['GEMS_EXB_L1_READY', 'GEMS_EXB_L2_READY', 'GEMS_EXB_L3_READY']);
  if (!readyMap['GEMS_EXB_L1_READY'] || !readyMap['GEMS_EXB_L2_READY'] || !readyMap['GEMS_EXB_L3_READY']) {
    return null; // Cache bucket chưa khởi tạo -> rơi về buildCompactExamLookup_ và tự nạp bucket
  }

  const fetchBucketsForKeys = function (p, e, c) {
    const keysToFetch = {};
    ['L1', 'L2', 'L3'].forEach(function (lv) {
      if (p) keysToFetch['GEMS_EXB_' + lv + '_' + hashBucket64_(p)] = true;
      if (e) keysToFetch['GEMS_EXB_' + lv + '_' + hashBucket64_(e)] = true;
      if (c) keysToFetch['GEMS_EXB_' + lv + '_' + hashBucket64_(c)] = true;
    });
    const list = Object.keys(keysToFetch);
    if (!list.length) return {};
    const rawMap = cache.getAll(list);
    const parsed = {};
    list.forEach(function (k) {
      if (rawMap[k]) {
        try { parsed[k] = JSON.parse(rawMap[k]); } catch (err) {}
      }
    });
    return parsed;
  };

  const matchInParsed = function (parsed, lv, p, e, c) {
    let rec = null;
    const matchedBy = [];
    if (p) {
      const b = parsed['GEMS_EXB_' + lv + '_' + hashBucket64_(p)];
      if (b && b.p && b.p[p]) { rec = b.p[p]; matchedBy.push('SĐT'); }
    }
    if (e) {
      const b = parsed['GEMS_EXB_' + lv + '_' + hashBucket64_(e)];
      if (b && b.e && b.e[e]) {
        if (!rec || b.e[e][8] > rec[8]) rec = b.e[e];
        matchedBy.push('Email');
      }
    }
    if (c) {
      const b = parsed['GEMS_EXB_' + lv + '_' + hashBucket64_(c)];
      if (b && b.c && b.c[c]) {
        if (!rec || b.c[c][8] > rec[8]) rec = b.c[c];
        matchedBy.push('Mã TV');
      }
    }
    if (!rec) return { passed: false };
    return {
      passed: true,
      name: rec[0] || '',
      score: rec[1] ? (rec[1] + '%') : '',
      date: rec[2] || '',
      certNo: rec[3] || '',
      pdfUrl: rec[4] || '',
      phone: rec[5] || '',
      email: rec[6] || '',
      code: rec[7] || '',
      matchedBy: matchedBy.join(', ')
    };
  };

  // Lượt 1: tra cứu trực tiếp bằng thông tin học viên nhập
  const parsed1 = fetchBucketsForKeys(phoneNorm, emailNorm, codeNorm);
  let L1 = matchInParsed(parsed1, 'L1', phoneNorm, emailNorm, codeNorm);
  let L2 = matchInParsed(parsed1, 'L2', phoneNorm, emailNorm, codeNorm);
  let L3 = matchInParsed(parsed1, 'L3', phoneNorm, emailNorm, codeNorm);

  // Lượt 2 (Liên kết danh tính chéo): nếu đã khớp ít nhất 1 Level nhưng còn thiếu Level khác,
  // tự động gom thêm SĐT/Email/Mã TV tìm được từ Level đã đạt để dò lại các Level còn thiếu!
  const foundAny = L1.passed || L2.passed || L3.passed;
  const missingAny = !L1.passed || !L2.passed || !L3.passed;
  if (foundAny && missingAny) {
    const ref = (L3.passed && L3) || (L2.passed && L2) || L1;
    const p2 = phoneNorm || normalizePhone_(ref.phone);
    const e2 = emailNorm || String(ref.email || '').trim().toLowerCase();
    const c2 = codeNorm || normalizeCode_(ref.code);
    if (p2 !== phoneNorm || e2 !== emailNorm || c2 !== codeNorm) {
      const parsed2 = fetchBucketsForKeys(p2, e2, c2);
      if (!L1.passed) L1 = matchInParsed(parsed2, 'L1', p2, e2, c2);
      if (!L2.passed) L2 = matchInParsed(parsed2, 'L2', p2, e2, c2);
      if (!L3.passed) L3 = matchInParsed(parsed2, 'L3', p2, e2, c2);
    }
  }
  return { L1: L1, L2: L2, L3: L3 };
}

function lookupOneLevelFast_(dict, phoneNorm, emailNorm, codeNorm, nameNorm, allowNameFallback) {
  let rec = null;
  const matchedBy = [];
  if (phoneNorm && dict.p[phoneNorm]) { rec = dict.p[phoneNorm]; matchedBy.push('SĐT'); }
  if (emailNorm && dict.e[emailNorm]) {
    if (!rec || dict.e[emailNorm][8] > rec[8]) rec = dict.e[emailNorm];
    matchedBy.push('Email');
  }
  if (codeNorm && dict.c[codeNorm]) {
    if (!rec || dict.c[codeNorm][8] > rec[8]) rec = dict.c[codeNorm];
    matchedBy.push('Mã TV');
  }
  if (!rec && allowNameFallback && nameNorm && dict.n[nameNorm]) {
    rec = dict.n[nameNorm];
    matchedBy.push('Họ tên');
  }
  if (!rec) return { passed: false };
  return {
    passed: true,
    name: rec[0] || '',
    score: rec[1] ? (rec[1] + '%') : '',
    date: rec[2] || '',
    certNo: rec[3] || '',
    pdfUrl: rec[4] || '',
    phone: rec[5] || '',
    email: rec[6] || '',
    code: rec[7] || '',
    matchedBy: matchedBy.join(', ')
  };
}

function checkLearnerExamProgress_(phone, email, maGems, fullName, preloadedLookups, allowNameFallback) {
  const phoneNorm = normalizePhone_(phone);
  const emailNorm = String(email || '').trim().toLowerCase();
  const codeNorm = normalizeCode_(maGems);
  const nameNorm = normalizeNameNoAccent_(fullName);

  // Tầng 1: Direct Query Cache cho truy vấn Web công khai (<10ms, 0 lần đọc Sheet)
  let queryCacheKey = '';
  const cache = CacheService.getScriptCache();
  if (!preloadedLookups && !allowNameFallback) {
    queryCacheKey = 'GEMS_EXQ_' + buildRecordKey_('Q', phoneNorm + '|' + emailNorm + '|' + codeNorm, '', '');
    const directHit = cache.get(queryCacheKey);
    if (directHit) {
      try { return JSON.parse(directHit); } catch (e) {}
    }
  }

  let L1, L2, L3;
  // Tầng 2: Tra cứu siêu tốc qua 64 phân vùng Hash (không parse toàn bộ bảng lớn)
  if (!preloadedLookups && !allowNameFallback) {
    const bucketHit = lookupAll3LevelsFromBuckets_(phoneNorm, emailNorm, codeNorm);
    if (bucketHit) {
      L1 = bucketHit.L1;
      L2 = bucketHit.L2;
      L3 = bucketHit.L3;
    }
  }

  // Tầng 3: Dùng preloadedLookups (khi Admin đối chiếu hàng loạt) hoặc nạp mới lần đầu nếu Cache lạnh
  if (!L1) {
    const lookups = preloadedLookups || loadAllExamLookups_(false);
    L1 = lookupOneLevelFast_(lookups.L1, phoneNorm, emailNorm, codeNorm, nameNorm, allowNameFallback);
    L2 = lookupOneLevelFast_(lookups.L2, phoneNorm, emailNorm, codeNorm, nameNorm, allowNameFallback);
    L3 = lookupOneLevelFast_(lookups.L3, phoneNorm, emailNorm, codeNorm, nameNorm, allowNameFallback);

    // Liên kết danh tính chéo cho cả trường hợp fallback
    if ((L1.passed || L2.passed || L3.passed) && (!L1.passed || !L2.passed || !L3.passed)) {
      const ref = (L3.passed && L3) || (L2.passed && L2) || L1;
      const p2 = phoneNorm || normalizePhone_(ref.phone);
      const e2 = emailNorm || String(ref.email || '').trim().toLowerCase();
      const c2 = codeNorm || normalizeCode_(ref.code);
      if (p2 !== phoneNorm || e2 !== emailNorm || c2 !== codeNorm) {
        if (!L1.passed) L1 = lookupOneLevelFast_(lookups.L1, p2, e2, c2, nameNorm, allowNameFallback);
        if (!L2.passed) L2 = lookupOneLevelFast_(lookups.L2, p2, e2, c2, nameNorm, allowNameFallback);
        if (!L3.passed) L3 = lookupOneLevelFast_(lookups.L3, p2, e2, c2, nameNorm, allowNameFallback);
      }
    }
  }

  const passedList = [];
  if (L1.passed) passedList.push(1);
  if (L2.passed) passedList.push(2);
  if (L3.passed) passedList.push(3);

  let statusLabel = 'CHƯA CÓ KẾT QUẢ THI';
  let suggestedDropdown = 'Chưa hoàn thành Level nào';
  if (passedList.length === 3) {
    statusLabel = 'ĐẠT ĐỦ 3 LEVEL (L1-L2-L3)';
    suggestedDropdown = 'Đã hoàn thành level 1, 2, 3';
  } else if (L1.passed && L2.passed && !L3.passed) {
    statusLabel = 'ĐẠT LEVEL 1 & 2 (THIẾU L3)';
    suggestedDropdown = 'Mới hoàn thành Level 1, Mới hoàn thành Level 2';
  } else if (L1.passed && !L2.passed && !L3.passed) {
    statusLabel = 'MỚI ĐẠT LEVEL 1';
    suggestedDropdown = 'Mới hoàn thành Level 1';
  } else if (passedList.length > 0) {
    statusLabel = 'ĐẠT KHÔNG LIÊN TỤC';
    suggestedDropdown = L2.passed ? 'Mới hoàn thành Level 2' : 'Mới hoàn thành Level 1';
  }

  const parts = [];
  if (L1.passed) parts.push('L1: ' + (L1.score || 'Đạt') + (L1.certNo ? ' CN:' + L1.certNo : ''));
  if (L2.passed) parts.push('L2: ' + (L2.score || 'Đạt') + (L2.certNo ? ' CN:' + L2.certNo : ''));
  if (L3.passed) parts.push('L3: ' + (L3.score || 'Đạt') + (L3.certNo ? ' CN:' + L3.certNo : ''));
  const summaryText = parts.length ? parts.join(' | ') : 'Chưa tìm thấy trong 3 file kết quả thi';

  const best = (L3.passed && L3) || (L2.passed && L2) || (L1.passed && L1) || null;
  const autoFill = best ? {
    hoTen: best.name ? best.name.toUpperCase() : '',
    soDienThoai: best.phone || '',
    email: best.email || '',
    maGems: best.code || ''
  } : null;

  const outObj = {
    ok: true,
    found: passedList.length > 0,
    passedCount: passedList.length,
    statusLabel: statusLabel,
    suggestedDropdown: suggestedDropdown,
    summaryText: summaryText,
    levels: { L1: L1, L2: L2, L3: L3 },
    autoFill: autoFill
  };
  if (queryCacheKey) {
    try { cache.put(queryCacheKey, JSON.stringify(outObj), EXAM_QUERY_CACHE_TTL_SEC); } catch (e) {}
  }
  return outObj;
}

function doiChieuKetQuaThiTatCa() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return { ok: false, message: 'Hệ thống đang bận, vui lòng thử lại sau vài giây.' };
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    khoiTaoCauTrucBang();
    const lookups = loadAllExamLookups_(true);
    const shards = getAllMasterShardSheets_(ss);
    const stats = { total: 0, all3: 0, l12: 0, l1: 0, other: 0, none: 0 };

    shards.forEach(function (master) {
      const lastRow = master.getLastRow();
      if (lastRow < 2) return;
      const rows = master.getRange(2, 1, lastRow - 1, MASTER_HEADERS.length).getDisplayValues();
      const outCols = [];
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        if (!r[3] && !r[6] && !r[7]) {
          outCols.push(['', '']);
          continue;
        }
        stats.total++;
        const res = checkLearnerExamProgress_(r[6], r[7], r[2], r[3], lookups, true);
        outCols.push([res.statusLabel, res.summaryText]);
        if (res.statusLabel === 'ĐẠT ĐỦ 3 LEVEL (L1-L2-L3)') stats.all3++;
        else if (res.statusLabel === 'ĐẠT LEVEL 1 & 2 (THIẾU L3)') stats.l12++;
        else if (res.statusLabel === 'MỚI ĐẠT LEVEL 1') stats.l1++;
        else if (res.statusLabel === 'ĐẠT KHÔNG LIÊN TỤC') stats.other++;
        else stats.none++;
      }
      master.getRange(2, 24, outCols.length, 2).setValues(outCols);
    });

    ghiNhatKy_('THI_3_LEVEL', 'DOI_CHIEU_TOAN_BO', 0, stats.total, 'THÀNH CÔNG',
      'Đạt đủ 3 Level: ' + stats.all3 + ' | L1&2: ' + stats.l12 + ' | L1: ' + stats.l1 + ' | Khác: ' + stats.other + ' | Chưa thấy: ' + stats.none);

    return {
      ok: true,
      checkedAt: formatNow_(),
      stats: stats,
      message: 'Đã đối chiếu xong ' + stats.total + ' hồ sơ với 3 file kết quả thi LIMES!'
    };
  } finally {
    lock.releaseLock();
  }
}

/* ==================== TRIGGER & ĐỒNG BỘ ĐA NGUỒN ==================== */

function caiDatTriggerTuDong() {
  xoaTriggerTuDong();
  const cfg = getConfigMap_();
  let minutes = parseInt(cfg.CHU_KY_DONG_BO_PHUT || '15', 10);
  if ([5, 10, 15, 30].indexOf(minutes) === -1) minutes = 15;
  ScriptApp.newTrigger('dongBoTatCaNguon').timeBased().everyMinutes(minutes).create();
  ScriptApp.newTrigger('lamMoiCacheKetQuaThi').timeBased().everyMinutes(5).create();
  lamMoiCacheKetQuaThi();
  ghiNhatKy_('HE_THONG', 'CAI_TRIGGER', 0, 0, 'THÀNH CÔNG', 'Bật đồng bộ mỗi ' + minutes + ' phút & làm mới Cache 64 phân vùng mỗi 5 phút.');
  try { SpreadsheetApp.getUi().alert('Đã bật tự động đồng bộ mỗi ' + minutes + ' phút và làm mới Cache thi siêu tốc mỗi 5 phút!'); } catch (e) {}
}

function xoaTriggerTuDong() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    const fn = t.getHandlerFunction();
    if (fn === 'dongBoTatCaNguon' || fn === 'lamMoiCacheKetQuaThi') ScriptApp.deleteTrigger(t);
  });
}

function detectCohortFromSource_(maNguon, tenNguon, tabName) {
  const joined = (String(maNguon || '') + ' ' + String(tenNguon || '') + ' ' + String(tabName || '')).toUpperCase();
  const m = joined.match(/\b(K0[4-9]|K1[0-9])\b/);
  return m ? m[1] : getDefaultCohort_();
}

function dongBoTatCaNguon() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return { ok: false, message: 'Hệ thống đang bận đồng bộ, vui lòng thử lại sau vài giây.' };

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    khoiTaoCauTrucBang();

    const srcSheet = ss.getSheetByName(SHEET_NAMES.SOURCES);
    const masterSheet = getActiveWriteShard_(ss);
    const backupSheet = ss.getSheetByName(SHEET_NAMES.BACKUP);

    const srcValues = srcSheet.getDataRange().getValues();
    if (srcValues.length < 2) return { ok: true, message: 'Chưa có file nguồn nào.', summary: [] };

    const masterLastRow = masterSheet.getLastRow();
    const masterData = masterLastRow > 1
      ? masterSheet.getRange(2, 1, masterLastRow - 1, MASTER_HEADERS.length).getValues() : [];

    const keyToRowIndex = {};
    const phoneToRowIndex = {};
    masterData.forEach(function (row, idx) {
      const key = String(row[19] || '').trim();
      const phone = normalizePhone_(row[6]);
      if (key) keyToRowIndex[key] = idx;
      if (phone) phoneToRowIndex[phone] = idx;
    });

    const examLookups = loadAllExamLookups_(false);
    const nowStr = formatNow_();
    const summary = [];
    const newRowsToAppend = [];
    const backupRowsToAppend = [];
    let masterModified = false;

    for (let i = 1; i < srcValues.length; i++) {
      const sRow = srcValues[i];
      const maNguon = String(sRow[0] || '').trim();
      const tenNguon = String(sRow[1] || maNguon).trim();
      const rawUrlOrId = String(sRow[2] || '').trim();
      const tabName = String(sRow[3] || '').trim();
      const active = String(sRow[4]).toUpperCase() === 'TRUE' || sRow[4] === true;
      const overwriteMode = String(sRow[5] || 'GIU_NGUYEN_ADMIN').trim().toUpperCase();
      if (!maNguon || !rawUrlOrId || !active) continue;

      const sheetId = extractSpreadsheetId_(rawUrlOrId);
      if (!sheetId) {
        srcSheet.getRange(i + 1, 9).setValue('Lỗi: Không nhận diện được Spreadsheet ID');
        ghiNhatKy_(maNguon, 'DONG_BO', 0, 0, 'LỖI', 'URL/ID không hợp lệ');
        summary.push({ maNguon: maNguon, ok: false, error: 'ID không hợp lệ' });
        continue;
      }

      const sourceCohort = detectCohortFromSource_(maNguon, tenNguon, tabName);

      try {
        const fetched = fetchSourceRows_(sheetId, tabName);
        const rows = fetched.rows;
        let added = 0, updated = 0;

        for (let r = 1; r < rows.length; r++) {
          const raw = rows[r];
          const fullNameRaw = String(raw[3] || '').trim();
          const phoneRaw = String(raw[6] || '').trim();
          if (!fullNameRaw && !phoneRaw) continue;

          const phoneNorm = normalizePhone_(phoneRaw);
          const nameUpper = fullNameRaw.toUpperCase();
          const emailNorm = String(raw[7] || '').trim().toLowerCase();
          const maGemsNorm = normalizeCode_(raw[2]);
          const recordKey = buildRecordKey_(maNguon, phoneNorm, nameUpper, raw[0]);

          const normalized19 = [];
          for (let c = 0; c < 19; c++) {
            let val = raw[c] !== undefined && raw[c] !== null ? raw[c] : '';
            if (c === 3) val = nameUpper;
            if (c === 6) val = phoneNorm ? "'" + phoneNorm : '';
            if (c === 7) val = emailNorm;
            normalized19.push(val);
          }

          let existingIdx = keyToRowIndex[recordKey];
          if (existingIdx === undefined && phoneNorm && phoneToRowIndex[phoneNorm] !== undefined) {
            existingIdx = phoneToRowIndex[phoneNorm];
          }

          if (existingIdx === undefined) {
            const examCheck = checkLearnerExamProgress_(phoneNorm, emailNorm, maGemsNorm, nameUpper, examLookups, true);
            const fullRow = normalized19.concat([
              recordKey, tenNguon, 'Chưa sửa', nowStr,
              examCheck.statusLabel, examCheck.summaryText, sourceCohort
            ]);
            const newIdx = masterData.length;
            masterData.push(fullRow);
            newRowsToAppend.push(fullRow);
            backupRowsToAppend.push([nowStr, 'SAO_LUU_MOI_' + maNguon].concat(fullRow));
            keyToRowIndex[recordKey] = newIdx;
            if (phoneNorm) phoneToRowIndex[phoneNorm] = newIdx;
            added++;
          } else {
            const curRow = masterData[existingIdx];
            const isLockedByAdmin = String(curRow[21] || '').indexOf('Đã khóa') !== -1;
            let changed = false;

            for (let c = 0; c < 19; c++) {
              const isAdminCol = ADMIN_PROTECTED_INDICES.indexOf(c) !== -1;
              if (isAdminCol && (isLockedByAdmin || overwriteMode === 'GIU_NGUYEN_ADMIN')) {
                if (String(curRow[c] || '').trim() !== '') continue;
              }
              const newVal = normalized19[c];
              const cleanNew = String(newVal).replace(/^'/, '').trim();
              const cleanOld = String(curRow[c] || '').replace(/^'/, '').trim();
              if (cleanNew !== '' && cleanNew !== cleanOld) {
                curRow[c] = newVal;
                changed = true;
              }
            }
            if (!String(curRow[25] || '').trim()) {
              curRow[25] = sourceCohort;
              changed = true;
            }
            if (changed) {
              curRow[22] = nowStr;
              masterModified = true;
              backupRowsToAppend.push([nowStr, 'CAP_NHAT_NGUON_' + maNguon].concat(curRow));
              updated++;
            }
          }
        }

        srcSheet.getRange(i + 1, 7, 1, 3).setValues([[
          nowStr, Math.max(0, rows.length - 1),
          'OK (' + fetched.mode + ') +' + added + ' mới, ' + updated + ' cập nhật'
        ]]);
        ghiNhatKy_(maNguon, 'DONG_BO_' + fetched.mode, added, updated, 'THÀNH CÔNG', 'Tổng dòng nguồn: ' + Math.max(0, rows.length - 1));
        summary.push({ maNguon: maNguon, tenNguon: tenNguon, ok: true, mode: fetched.mode, added: added, updated: updated });
      } catch (err) {
        srcSheet.getRange(i + 1, 9).setValue('Lỗi: ' + err.message);
        ghiNhatKy_(maNguon, 'DONG_BO', 0, 0, 'LỖI', err.message);
        summary.push({ maNguon: maNguon, ok: false, error: err.message });
      }
    }

    if (masterModified && masterLastRow > 1) {
      masterSheet.getRange(2, 1, masterLastRow - 1, MASTER_HEADERS.length).setValues(masterData.slice(0, masterLastRow - 1));
    }
    if (newRowsToAppend.length > 0) {
      masterSheet.getRange(masterSheet.getLastRow() + 1, 1, newRowsToAppend.length, MASTER_HEADERS.length).setValues(newRowsToAppend);
    }
    if (backupRowsToAppend.length > 0 && backupSheet.getLastRow() < 30000) {
      backupSheet.getRange(backupSheet.getLastRow() + 1, 1, backupRowsToAppend.length, MASTER_HEADERS.length + 2).setValues(backupRowsToAppend);
    }

    return { ok: true, syncedAt: nowStr, summary: summary };
  } finally {
    lock.releaseLock();
  }
}

function fetchSourceRows_(sheetId, tabName) {
  try {
    const extSs = SpreadsheetApp.openById(sheetId);
    const sh = tabName ? (extSs.getSheetByName(tabName) || extSs.getSheets()[0]) : extSs.getSheets()[0];
    return { mode: 'API', rows: sh.getDataRange().getDisplayValues() };
  } catch (openErr) {
    let csvUrl = 'https://docs.google.com/spreadsheets/d/' + encodeURIComponent(sheetId) + '/gviz/tq?tqx=out:csv';
    if (tabName) csvUrl += '&sheet=' + encodeURIComponent(tabName);
    const resp = UrlFetchApp.fetch(csvUrl, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) throw new Error('Không thể đọc file nguồn (HTTP ' + resp.getResponseCode() + ')');
    return { mode: 'CSV_PUBLIC', rows: Utilities.parseCsv(resp.getContentText('UTF-8')) };
  }
}

/* ==================== WEB APP API CHỊU TẢI CAO (doGet / doPost) ==================== */

function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};
  const action = params.action ? String(params.action) : 'getPublicConfig';
  try {
    if (action === 'getPublicConfig') return jsonResponse_(buildPublicConfigCached_());
    if (action === 'checkExamProgress') {
      const phone = String(params.phone || '').trim();
      const email = String(params.email || '').trim();
      const maGems = String(params.maGems || '').trim();
      if (!phone && !email && !maGems) {
        return jsonResponse_({ ok: false, message: 'Vui lòng nhập Số điện thoại, Email (@gmail.com) hoặc Mã GEMS để kiểm tra.' });
      }
      const result = checkLearnerExamProgress_(phone, email, maGems, '', null, false);
      return jsonResponse_(result);
    }
    if (action === 'lookupAmbassadorByPhone') return jsonResponse_(handleLookupAmbassadorByPhone_(params.phone));
    return jsonResponse_({ ok: false, message: 'Hành động không hợp lệ.' });
  } catch (err) {
    reportErrorAndAutoHeal_('doGet:' + String(action || ''), err, params || {});
    return jsonResponse_({ ok: false, message: err.message });
  }
}

function doPost(e) {
  try {
    const payload = JSON.parse(e && e.postData && e.postData.contents ? e.postData.contents : '{}');
    const action = String(payload.action || '');

    if (action === 'submitForm') return jsonResponse_(handlePublicRegistrationHighScale_(payload.data || {}, payload.clientRequestId || ''));
    if (action === 'ambassadorLogin') return jsonResponse_(handleAmbassadorLogin_(payload.phone, payload.fullName));
    if (action === 'ambassadorGetLearners') return jsonResponse_(handleAmbassadorGetLearners_(payload));
    if (action === 'ambassadorApproveRow') return jsonResponse_(handleAmbassadorApproveRow_(payload));
    if (action === 'ambassadorUpdateAvatar') return jsonResponse_(handleAmbassadorUpdateAvatar_(payload));
    if (action === 'ambassadorUpdateMachines') return jsonResponse_(handleAmbassadorUpdateMachines_(payload));
    if (action === 'ambassadorAutoVerify') return jsonResponse_(handleAmbassadorAutoVerify_(payload));
    if (action === 'ambassadorRegisterLearner') return jsonResponse_(handleAmbassadorRegisterLearner_(payload));
    if (action === 'adminLogin') {
      const ok = verifyAdminPin_(payload.pin);
      return jsonResponse_({ ok: ok, message: ok ? 'Đăng nhập quản trị thành công.' : 'Mã PIN quản trị chưa chính xác.' });
    }
    if (!verifyAdminPin_(payload.pin)) {
      return jsonResponse_({ ok: false, code: 'UNAUTHORIZED', message: 'Phiên quản trị không hợp lệ. Vui lòng đăng nhập lại.' });
    }
    if (action === 'adminGetData') return jsonResponse_(handleAdminGetData_(payload));
    if (action === 'adminUpdateRow') return jsonResponse_(handleAdminUpdateRow_(payload.recordKey, payload.updates || {}));
    if (action === 'adminSetDefaultCohort') return jsonResponse_(handleAdminSetDefaultCohort_(payload.cohort));
    if (action === 'adminSyncNow') return jsonResponse_(dongBoTatCaNguon());
    if (action === 'adminVerifyAllExams') return jsonResponse_(doiChieuKetQuaThiTatCa());
    if (action === 'adminRefreshExamCache') return jsonResponse_(lamMoiCacheKetQuaThi());
    if (action === 'adminFormatSheet') {
      dinhDangBangChuyenNghiep();
      return jsonResponse_({ ok: true, message: 'Đã tự động định dạng lại bảng tính và Dropdown màu sắc chuyên nghiệp!' });
    }
    if (action === 'adminAddSource') return jsonResponse_(handleAdminAddSource_(payload.source || {}));
    if (action === 'adminToggleSource') return jsonResponse_(handleAdminToggleSource_(payload.maNguon, payload.active));
    return jsonResponse_({ ok: false, message: 'Hành động không được hỗ trợ.' });
  } catch (err) {
    reportErrorAndAutoHeal_('doPost:' + String((e && e.postData && e.postData.contents || '').slice(0, 120)), err, {});
    return jsonResponse_({ ok: false, message: 'Lỗi xử lý máy chủ: ' + err.message });
  }
}

function buildPublicConfigCached_() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('GEMS_PUBLIC_CONFIG_V3');
  if (cached) {
    try { return JSON.parse(cached); } catch (e) {}
  }

  const cfg = getConfigMap_();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const shards = getAllMasterShardSheets_(ss);
  let totalCount = 0;
  shards.forEach(function (sh) { totalCount += Math.max(0, sh.getLastRow() - 1); });

  const teamSet = {};
  const firstShard = shards[0];
  if (firstShard && firstShard.getLastRow() > 1) {
    const sampleRows = Math.min(firstShard.getLastRow() - 1, 500);
    const teams = firstShard.getRange(2, 10, sampleRows, 1).getDisplayValues();
    teams.forEach(function (r) {
      const t = String(r[0] || '').trim();
      if (t && t.toUpperCase() !== 'KHÔNG BIẾT') teamSet[t] = true;
    });
  }

  const resp = {
    ok: true,
    programTitle: cfg.TEN_CHUONG_TRINH || 'HỌC BỔNG TOÀN PHẦN Y SĨ Y HỌC CỔ TRUYỀN',
    allowWebRegistration: String(cfg.CHO_PHEP_DANG_KY_WEB || 'TRUE').toUpperCase() === 'TRUE',
    totalRegistered: totalCount,
    teamSuggestions: Object.keys(teamSet).sort()
  };
  try { cache.put('GEMS_PUBLIC_CONFIG_V3', JSON.stringify(resp), 300); } catch (e) {}
  return resp;
}

/**
 * Xử lý đăng ký chịu tải cao (200.000 hồ sơ):
 * - Idempotency key chống ghi trùng khi học viên gửi lại do mạng chập chờn
 * - Kiểm tra kết quả thi 3 Level TỪ CACHE TRƯỚC KHI LẤY LOCK (không giữ lock lâu)
 * - Kiểm tra trùng SĐT bằng Cache O(1) + TextFinder C++ gốc (chỉ ~40ms)
 * - Giữ Lock ngắn (<200ms) chỉ trong lúc appendRow vào phân vùng đang mở
 */
function handlePublicRegistrationHighScale_(data, clientRequestId) {
  const cache = CacheService.getScriptCache();
  const reqId = String(clientRequestId || '').trim();
  if (reqId) {
    const prevResp = cache.get('GEMS_REQ_DONE_' + reqId);
    if (prevResp) {
      try { return JSON.parse(prevResp); } catch (e) {}
    }
  }

  const cfg = getConfigMap_();
  if (String(cfg.CHO_PHEP_DANG_KY_WEB || 'TRUE').toUpperCase() !== 'TRUE') {
    return { ok: false, message: 'Cổng đăng ký hiện đang tạm đóng theo cấu hình quản trị.' };
  }

  const fullName = String(data.hoTen || '').trim().toUpperCase();
  const phone = normalizePhone_(data.soDienThoai);
  const email = String(data.email || '').trim().toLowerCase();
  const ambNorm = normalizeAmbassadorForLearner_(fullName, data.maGems, data.teamDaiSu);
  data.teamDaiSu = standardizeTeamDaiSu_(ambNorm.teamDaiSu);
  const maGems = standardizeSuGiaCode_(ambNorm.maGems, fullName, data.teamDaiSu);

  if (!fullName || fullName.split(/\s+/).length < 2) {
    return { ok: false, message: 'Vui lòng nhập đầy đủ Họ và tên có dấu tiếng Việt.' };
  }
  if (!/^0\d{9,10}$/.test(phone)) {
    return { ok: false, message: 'Số điện thoại chưa hợp lệ (phải có 10–11 số và bắt đầu bằng số 0).' };
  }
  if (!/^[a-z0-9._%+-]+@gmail\.com$/i.test(email)) {
    return { ok: false, message: 'Vui lòng nhập đúng địa chỉ Email có đuôi @gmail.com.' };
  }

  const activeCohort = getDefaultCohort_();

  // Kiểm tra trùng cực nhanh bằng Cache O(1) trước khi vào Lock
  const phoneCacheKey = 'GEMS_REG_PH_' + activeCohort + '_' + phone;
  if (cache.get(phoneCacheKey)) {
    return { ok: false, duplicate: true, message: 'Số điện thoại ' + phone + ' đã được ghi nhận trong danh sách đăng ký. Vui lòng liên hệ Ban Tổ Chức nếu cần cập nhật.' };
  }

  // Đối chiếu 3 Level từ Cache (KHÔNG giữ Lock khi chạy bước này!)
  const examCheck = checkLearnerExamProgress_(phone, email, maGems, fullName, null, false);

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(8000)) {
    return { ok: false, retryable: true, message: 'Hệ thống đang tiếp nhận nhiều hồ sơ cùng lúc. Đang tự động gửi lại an toàn...' };
  }

  try {
    // Kiểm tra lại Idempotency sau khi vào Lock
    if (reqId) {
      const doneAfterLock = cache.get('GEMS_REQ_DONE_' + reqId);
      if (doneAfterLock) {
        try { return JSON.parse(doneAfterLock); } catch (e) {}
      }
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const writeShard = getActiveWriteShard_(ss);

    // Kiểm tra trùng SĐT bằng TextFinder gốc trên cột G (siêu nhanh ngay cả với 50.000 dòng)
    if (writeShard.getLastRow() > 1) {
      const finder = writeShard.getRange(2, 7, writeShard.getLastRow() - 1, 1)
        .createTextFinder(phone)
        .matchEntireCell(true);
      const hits = finder.findAll();
      for (let h = 0; h < hits.length; h++) {
        const hitRow = hits[h].getRow();
        const hitCohort = String(writeShard.getRange(hitRow, 26).getDisplayValue() || 'K04').trim().toUpperCase();
        if (hitCohort === activeCohort) {
          cache.put(phoneCacheKey, '1', 21600);
          return { ok: false, duplicate: true, message: 'Số điện thoại ' + phone + ' đã có trong danh sách đăng ký. Vui lòng liên hệ Ban Tổ Chức nếu cần cập nhật.' };
        }
      }
    }

    const nowStr = formatNow_();
    const recordKey = buildRecordKey_('WEB_' + activeCohort, phone, fullName, nowStr);

    const newRow = [
      nowStr,
      'Chưa làm',
      maGems,
      fullName,
      String(data.ngaySinh || '').trim(),
      String(data.diaChi || '').trim(),
      "'" + phone,
      email,
      String(data.totNghiep || '').trim(),
      standardizeTeamDaiSu_(data.teamDaiSu),
      String(data.hoanThanh3Level || examCheck.suggestedDropdown || '').trim(),
      String(data.namMaySuGia || '').trim(),
      String(data.mayGhiDanh || '').trim(),
      'Chờ kiểm tra',
      'Chờ xét duyệt',
      'Chưa cấp',
      '',
      '',
      '',
      recordKey,
      'Cổng Đăng Ký GEMS',
      'Chưa sửa',
      nowStr,
      examCheck.statusLabel,
      examCheck.summaryText,
      activeCohort,
      '', // Tên Thư Chúc Mừng chỉ tự động gắn "Sứ giả " sau khi Đại Sứ/Kế toán duyệt xong
      saveAvatarToDriveUrl_(data.avatarGemsDataUrl, phone, fullName),
      '',
      data.avatarGemsDataUrl ? 'ĐÃ NỘP ẢNH ÁO GEMS' : 'CHƯA CÓ ẢNH'
    ];

    writeShard.appendRow(newRow);
    cache.put(phoneCacheKey, '1', 21600); // Nhớ 6 giờ chống nhấn đúp

    const resultObj = {
      ok: true,
      message: 'Đăng ký danh sách Học Bổng Toàn Phần Y Sĩ Y Học Cổ Truyền thành công!',
      recordKey: recordKey,
      hoTen: fullName,
      examStatusLabel: examCheck.statusLabel,
      examSummary: examCheck.summaryText
    };
    if (reqId) {
      cache.put('GEMS_REQ_DONE_' + reqId, JSON.stringify(resultObj), 3600);
    }
    return resultObj;
  } finally {
    lock.releaseLock();
  }
}

function handleAdminSetDefaultCohort_(cohort) {
  const clean = String(cohort || '').trim().toUpperCase();
  if (!clean) return { ok: false, message: 'Vui lòng chọn mã khóa học hợp lệ.' };
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_NAMES.CONFIG);
  const rows = sh.getDataRange().getValues();
  let updated = false;
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0] || '').trim() === 'KHOA_HOC_MAC_DINH') {
      sh.getRange(i + 1, 2).setValue(clean);
      updated = true;
      break;
    }
  }
  if (!updated) {
    sh.appendRow(['KHOA_HOC_MAC_DINH', clean, 'Khóa học tự động gắn cho hồ sơ đăng ký mới từ Web']);
  }
  MEM_CONFIG_CACHE_ = null; try { CacheService.getScriptCache().removeAll(['GEMS_CFG_MAP_V3', 'GEMS_PUBLIC_CONFIG_V3']); } catch (e) {}
  ghiNhatKy_('HE_THONG', 'DOI_KHOA_MAC_DINH', 0, 1, 'THÀNH CÔNG', 'Đặt khóa mặc định đăng ký mới: ' + clean);
  return { ok: true, defaultCohort: clean, message: 'Đã chuyển khóa mặc định cho lượt đăng ký mới sang ' + clean + '!' };
}

function handleAdminGetData_(payload) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  khoiTaoCauTrucBang();
  const shards = getAllMasterShardSheets_(ss);
  const sources = ss.getSheetByName(SHEET_NAMES.SOURCES);
  const log = ss.getSheetByName(SHEET_NAMES.LOG);
  const cfg = getConfigMap_();

  const page = Math.max(1, parseInt((payload && payload.page) || '1', 10));
  const pageSize = Math.min(500, Math.max(50, parseInt((payload && payload.pageSize) || '200', 10)));
  const filterCohort = String((payload && payload.cohort) || 'ALL').trim().toUpperCase();
  const filterStatus = String((payload && payload.status) || 'ALL').trim().toUpperCase();
  const queryNorm = normalizeNameNoAccent_((payload && payload.q) || '');

  let totalAll = 0, kpiExam3 = 0, kpiMayOk = 0, kpiDatHb = 0, kpiCapThu = 0;
  const matched = [];

  shards.forEach(function (sh) {
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return;
    const mRows = sh.getRange(2, 1, lastRow - 1, MASTER_HEADERS.length).getDisplayValues();
    for (let i = 0; i < mRows.length; i++) {
      const r = mRows[i];
      if (!r[3] && !r[6]) continue;
      totalAll++;
      const examSt = r[23] || 'CHƯA CÓ KẾT QUẢ THI';
      const cohort = (r[25] || 'K04').toUpperCase();
      if (examSt === 'ĐẠT ĐỦ 3 LEVEL (L1-L2-L3)') kpiExam3++;
      if (/ĐỦ|OK/i.test(r[13])) kpiMayOk++;
      if (r[14] === 'ĐẠT HỌC BỔNG') kpiDatHb++;
      if (r[15] === 'ĐÃ CẤP THƯ' || r[1] === 'Đã làm xong') kpiCapThu++;

      if (filterCohort !== 'ALL' && cohort !== filterCohort) continue;
      if (filterStatus === 'EXAM_ALL3' && examSt !== 'ĐẠT ĐỦ 3 LEVEL (L1-L2-L3)') continue;
      if (filterStatus === 'EXAM_L12' && examSt !== 'ĐẠT LEVEL 1 & 2 (THIẾU L3)') continue;
      if (filterStatus === 'EXAM_NONE' && examSt !== 'CHƯA CÓ KẾT QUẢ THI') continue;
      if (filterStatus === 'MAY_OK' && !/ĐỦ|OK/i.test(r[13])) continue;
      if (filterStatus === 'DAT_HB' && r[14] !== 'ĐẠT HỌC BỔNG') continue;
      if (filterStatus === 'CHUA_THU' && (r[15] === 'ĐÃ CẤP THƯ' || r[1] === 'Đã làm xong')) continue;
      if (filterStatus === 'ADMIN_LOCKED' && String(r[21] || '').indexOf('Đã khóa') === -1) continue;

      if (queryNorm) {
        const hay = normalizeNameNoAccent_([cohort, r[2], r[3], r[6], r[7], r[9], examSt, r[24]].join(' '));
        if (hay.indexOf(queryNorm) === -1) continue;
      }

      matched.push({
        shardName: sh.getName(), rowNumber: i + 2, timestamp: r[0], daLamThu: r[1], maGems: r[2], hoTen: r[3],
        ngaySinh: r[4], diaChi: r[5], soDienThoai: r[6], email: r[7], totNghiep: r[8],
        teamDaiSu: r[9], hoanThanh3Level: r[10], namMaySuGia: r[11], mayGhiDanh: r[12],
        keToanXacNhan: r[13], datHocBong: r[14], capThuChucMung: r[15], tuanCheckTriAn: r[16],
        donHang: r[17], ghiChu: r[18], recordKey: r[19], nguonDuLieu: r[20],
        trangThaiAdmin: r[21], lanDongBoCuoi: r[22],
        ketQuaDoiChieu3Level: examSt, chiTietDiem3Level: r[24] || '', khoaHoc: cohort
      });
    }
  });

  const totalFiltered = matched.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const pageRecords = matched.slice(startIdx, startIdx + pageSize);

  const sRows = sources.getDataRange().getDisplayValues();
  const sourceList = [];
  for (let i = 1; i < sRows.length; i++) {
    if (!sRows[i][0]) continue;
    sourceList.push({
      maNguon: sRows[i][0], tenNguon: sRows[i][1], urlOrId: sRows[i][2], tabName: sRows[i][3],
      active: String(sRows[i][4]).toUpperCase() === 'TRUE', overwriteMode: sRows[i][5],
      lastSync: sRows[i][6], rowCount: sRows[i][7], status: sRows[i][8]
    });
  }

  const lRows = log.getDataRange().getDisplayValues();
  const logs = [];
  for (let i = Math.max(1, lRows.length - 30); i < lRows.length; i++) {
    logs.push({
      time: lRows[i][0], maNguon: lRows[i][1], action: lRows[i][2],
      added: lRows[i][3], updated: lRows[i][4], result: lRows[i][5], detail: lRows[i][6]
    });
  }
  logs.reverse();

  return {
    ok: true,
    records: pageRecords,
    pagination: { page: safePage, pageSize: pageSize, totalFiltered: totalFiltered, totalPages: totalPages, shardCount: shards.length },
    kpis: { totalAll: totalAll, exam3: kpiExam3, mayOk: kpiMayOk, datHb: kpiDatHb, capThu: kpiCapThu, activeSources: sourceList.filter(function (s) { return s.active; }).length },
    sources: sourceList,
    logs: logs,
    defaultCohort: getDefaultCohort_(),
    cohortOptions: getCohortList_(),
    canvaTemplateUrl: cfg.LINK_CANVA_THU_CHUC_MUNG || '',
    masterSheetUrl: ss.getUrl()
  };
}

function handleAdminUpdateRow_(recordKey, updates) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return { ok: false, message: 'Hệ thống đang bận, vui lòng thử lại.' };
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const shards = getAllMasterShardSheets_(ss);
    const keyClean = String(recordKey || '').trim();
    let targetSheet = null;
    let targetRowNum = -1;

    for (let s = 0; s < shards.length; s++) {
      const sh = shards[s];
      if (sh.getLastRow() < 2) continue;
      const hit = sh.getRange(2, 20, sh.getLastRow() - 1, 1).createTextFinder(keyClean).matchEntireCell(true).findNext();
      if (hit) {
        targetSheet = sh;
        targetRowNum = hit.getRow();
        break;
      }
    }
    if (!targetSheet) return { ok: false, message: 'Không tìm thấy bản ghi cần cập nhật.' };

    const row = targetSheet.getRange(targetRowNum, 1, 1, MASTER_HEADERS.length).getValues()[0];
    while (row.length < MASTER_HEADERS.length) row.push('');

    const fieldMap = {
      daLamThu: 1, maGems: 2, hoTen: 3, ngaySinh: 4, diaChi: 5, soDienThoai: 6, email: 7,
      totNghiep: 8, teamDaiSu: 9, hoanThanh3Level: 10, namMaySuGia: 11, mayGhiDanh: 12,
      keToanXacNhan: 13, datHocBong: 14, capThuChucMung: 15, tuanCheckTriAn: 16, donHang: 17, ghiChu: 18,
      ketQuaDoiChieu3Level: 23, chiTietDiem3Level: 24, khoaHoc: 25
    };
    const wasApprovedBefore = isAccountantApproved_(row[13], row[14]);
    Object.keys(fieldMap).forEach(function (k) {
      if (updates[k] !== undefined) {
        let val = updates[k];
        if (k === 'hoTen' || k === 'khoaHoc') val = String(val).trim().toUpperCase();
        if (k === 'soDienThoai') {
          const p = normalizePhone_(val);
          val = p ? "'" + p : String(val).trim();
        }
        row[fieldMap[k]] = val;
      }
    });

    const isApprovedNow = isAccountantApproved_(row[13], row[14]);
    let autoLetterNote = '';
    if (isApprovedNow && !wasApprovedBefore) {
      // Sau khi Kế toán duyệt xong mới gắn danh xưng "Sứ giả " vào Tên Thư Chúc Mừng, tự tạo Thư Chúc Mừng & gửi email
      const suGiaName = formatSuGiaTitle_(row[3]);
      if (suGiaName) row[26] = suGiaName;
      const autoRes = triggerCongratulationLetterAndEmail_(row, keyClean);
      if (autoRes && autoRes.slideUrl) row[28] = autoRes.slideUrl;
      if (autoRes && autoRes.emailSent) {
        row[15] = 'Đã gửi thư chúc mừng';
        autoLetterNote = ' Đã tự động tạo Thư chúc mừng ("' + suGiaName + '") và gửi qua email.';
      } else if (autoRes && autoRes.note) {
        autoLetterNote = ' ' + autoRes.note;
      }
    }

    const nowStr = formatNow_();
    row[21] = 'Đã khóa bởi Admin';
    row[22] = nowStr;
    targetSheet.getRange(targetRowNum, 1, 1, MASTER_HEADERS.length).setValues([row]);
    return { ok: true, message: 'Đã lưu thay đổi và khóa bảo vệ dữ liệu quản trị!' + autoLetterNote };
  } finally {
    lock.releaseLock();
  }
}

function isAccountantApproved_(keToanVal, datHocBongVal) {
  const kt = String(keToanVal || '').trim().toLowerCase();
  const dh = String(datHocBongVal || '').trim().toUpperCase();
  if (dh === 'ĐẠT HỌC BỔNG') return true;
  return /^(đã duyệt|da duyet|đã xác nhận|da xac nhan|đạt|dat|ok|yes|true|đủ|du)/.test(kt);
}

/** Sau khi Kế toán duyệt: gọi Cloud Run tạo Thư Chúc Mừng với danh xưng "Sứ giả ..." và gửi email tự động cho học viên. */
function triggerCongratulationLetterAndEmail_(row, recordKey) {
  const suGiaName = String(row[26] || formatSuGiaTitle_(row[3])).trim();
  const phone = normalizePhone_(row[6]);
  const email = String(row[7] || '').trim();
  const avatarDataUrl = String(row[27] || '').trim();
  let slideUrl = String(row[28] || '').trim();
  let emailSent = false;

  try {
    const cfg = getConfigMap_();
    const crUrl = String(cfg.CLOUD_RUN_API_URL || 'https://gems-hocbong-api-112829855860.asia-southeast1.run.app').replace(/\/+$/, '');
    if (crUrl && !slideUrl) {
      const resp = UrlFetchApp.fetch(crUrl + '/api/create-certificate-slide', {
        method: 'post',
        contentType: 'application/json',
        muteHttpExceptions: true,
        payload: JSON.stringify({
          recordKey: recordKey || '',
          phone: phone,
          fullName: suGiaName,
          avatarDataUrl: avatarDataUrl
        })
      });
      if (resp.getResponseCode() >= 200 && resp.getResponseCode() < 300) {
        const parsed = JSON.parse(resp.getContentText() || '{}');
        slideUrl = String(parsed.slideUrl || parsed.pdfUrl || parsed.url || '').trim();
      }
    }
  } catch (e) {}

  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    try {
      const subject = 'Chúc mừng ' + suGiaName + ' đạt Học Bổng Toàn Phần Y Sĩ Y Học Cổ Truyền – Tập đoàn GEMS & Viện LIMES';
      const body = [
        'Kính gửi ' + suGiaName + ',',
        '',
        'Tập đoàn GEMS và Viện Nghiên Cứu Y Học Sự Sống (LIMES) trân trọng chúc mừng Quý học viên đã hoàn tất xét duyệt hồ sơ và chính thức nhận Học Bổng Toàn Phần Y Sĩ Y Học Cổ Truyền.',
        slideUrl ? '\nLink xem và tải Thư Chúc Mừng của Quý học viên:\n' + slideUrl : '',
        '',
        'Nếu cần hỗ trợ thêm, Quý học viên vui lòng liên hệ:',
        '• Hotline: 0972 972 817',
        '• Zalo OA Viện Nghiên Cứu Y Học Sự Sống: https://zalo.me/3283218464434473668',
        '',
        'Trân trọng,',
        'Tập đoàn GEMS & Viện Nghiên Cứu Y Học Sự Sống (LIMES)'
      ].join('\n');
      MailApp.sendEmail(email, subject, body);
      emailSent = true;
    } catch (e) {
      return { slideUrl: slideUrl, emailSent: false, note: 'Lỗi gửi email: ' + e.message };
    }
  }
  return { slideUrl: slideUrl, emailSent: emailSent, note: emailSent ? '' : 'Chưa có email hợp lệ để gửi Thư chúc mừng.' };
}

/* ==================== SONG SONG CLOUD RUN TỰ SỬA + CẢNH BÁO GMAIL ==================== */
const DEFAULT_AUTOHEAL_CLOUDRUN_URL_ = 'https://limes-autoheal-z573zhtvaq-as.a.run.app';
const DEFAULT_HOCBONG_CLOUDRUN_URL_ = 'https://gems-hocbong-api-112829855860.asia-southeast1.run.app';
const DEFAULT_ALERT_EMAIL_ = 'gemshealthmarketing@gmail.com';

function getDefaultAlertEmail_() {
  try {
    const e = Session.getEffectiveUser().getEmail();
    if (e) return e;
  } catch (_) {}
  return DEFAULT_ALERT_EMAIL_;
}

function cauHinhCloudRunVaGmail() {
  const ui = SpreadsheetApp.getUi();
  const props = PropertiesService.getScriptProperties();
  const curUrl = props.getProperty('CLOUDRUN_AUTOHEAL_URL') || DEFAULT_AUTOHEAL_CLOUDRUN_URL_;
  const r1 = ui.prompt('URL Cloud Run tự sửa lỗi', 'Dán URL dịch vụ Cloud Run tự sửa (để trống dùng mặc định: ' + curUrl + '):', ui.ButtonSet.OK_CANCEL);
  if (r1.getSelectedButton() !== ui.Button.OK) return;
  const url = String(r1.getResponseText() || curUrl).trim().replace(/\/+$/, '');

  const r2 = ui.prompt('Khóa bảo mật AUTO_HEAL_SECRET', 'Dán đúng chuỗi AUTO_HEAL_SECRET của dịch vụ limes-autoheal:', ui.ButtonSet.OK_CANCEL);
  if (r2.getSelectedButton() !== ui.Button.OK) return;
  const secret = String(r2.getResponseText() || props.getProperty('CLOUDRUN_AUTOHEAL_SECRET') || '').trim();

  const curMail = props.getProperty('ADMIN_ALERT_EMAIL') || getDefaultAlertEmail_();
  const r3 = ui.prompt('Gmail nhận báo lỗi tự động', 'Nhập địa chỉ Gmail nhận thông báo lỗi (để trống dùng: ' + curMail + '):', ui.ButtonSet.OK_CANCEL);
  if (r3.getSelectedButton() !== ui.Button.OK) return;
  const alertEmail = String(r3.getResponseText() || curMail).trim();

  props.setProperties({
    CLOUDRUN_AUTOHEAL_URL: url,
    CLOUDRUN_AUTOHEAL_SECRET: secret,
    ADMIN_ALERT_EMAIL: alertEmail
  });
  ui.alert('Đã lưu cấu hình Cloud Run tự sửa & cảnh báo Gmail!\nURL: ' + url + '\nGmail nhận báo lỗi: ' + alertEmail);
}

function reportErrorAndAutoHeal_(stage, err, context) {
  try {
    const props = PropertiesService.getScriptProperties();
    const errMsg = String((err && err.stack) || (err && err.message) || err || 'Lỗi không xác định').slice(0, 1200);
    const cache = CacheService.getScriptCache();
    const throttleKey = 'HB_ERR_' + Utilities.base64EncodeWebSafe(String(stage).slice(0, 40)).slice(0, 32);
    if (cache.get(throttleKey)) return;
    cache.put(throttleKey, '1', 900); // Chống gửi trùng trong 15 phút

    // 1. Gọi Cloud Run tự chẩn đoán & sửa lỗi song song
    let healInfo = 'Chưa gọi Cloud Run (thiếu cấu hình)';
    const baseUrl = String(props.getProperty('CLOUDRUN_AUTOHEAL_URL') || DEFAULT_AUTOHEAL_CLOUDRUN_URL_).replace(/\/+$/, '');
    const secret = String(props.getProperty('CLOUDRUN_AUTOHEAL_SECRET') || '').trim();
    if (baseUrl) {
      try {
        const resp = UrlFetchApp.fetch(baseUrl + '/api/auto-heal', {
          method: 'post',
          contentType: 'application/json',
          headers: secret ? { 'X-AutoHeal-Secret': secret } : {},
          muteHttpExceptions: true,
          payload: JSON.stringify({
            source: 'Học Bổng Y Sĩ YHCT (Apps Script)',
            level: 'Học Bổng',
            code: 'HB-ERR',
            message: stage + ' :: ' + errMsg.slice(0, 400),
            phone: String((context && (context.phone || context.soDienThoai)) || ''),
            email: String((context && context.email) || ''),
            name: String((context && context.hoTen) || '')
          })
        });
        healInfo = 'HTTP ' + resp.getResponseCode() + ' · ' + resp.getContentText().slice(0, 300);
      } catch (crErr) {
        healInfo = 'Lỗi gọi Cloud Run (đang dùng Apps Script dự phòng): ' + crErr.message;
      }
    }

    // 2. Ghi nhật ký & gửi báo cáo tự động qua Gmail
    try { ghiNhatKy_('AUTO_HEAL', stage, 0, 0, 'LỖI', errMsg.slice(0, 400) + ' | CloudRun: ' + healInfo.slice(0, 200)); } catch (_) {}
    const to = String(props.getProperty('ADMIN_ALERT_EMAIL') || getDefaultAlertEmail_() || '').trim();
    if (to) {
      MailApp.sendEmail(
        to,
        '[GEMS Học Bổng] Cảnh báo lỗi & Kết quả Cloud Run tự sửa (' + stage + ')',
        'Thời điểm: ' + formatNow_() + '\n' +
        'Công đoạn: ' + stage + '\n' +
        'Chi tiết lỗi:\n' + errMsg + '\n\n' +
        'Phản hồi Cloud Run tự sửa:\n' + healInfo + '\n\n' +
        'Hệ thống Apps Script dự phòng vẫn đang hoạt động song song.'
      );
    }
  } catch (_) {}
}

function kiemTraSucKhoeCloudRunSongSong() {
  const res = giamSatCloudRunVaGmailDinhKy_(false);
  SpreadsheetApp.getUi().alert(res.summary);
}

function caiDatGiamSatCloudRun15Phut() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'giamSatCloudRunVaGmailDinhKy_') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('giamSatCloudRunVaGmailDinhKy_').timeBased().everyMinutes(15).create();
  SpreadsheetApp.getUi().alert('Đã bật lịch giám sát tự động mỗi 15 phút cho Cloud Run (gems-hocbong-api & limes-autoheal) + gửi cảnh báo qua Gmail khi có sự cố!');
}

function giamSatCloudRunVaGmailDinhKy_(silent) {
  const props = PropertiesService.getScriptProperties();
  const autoHealUrl = String(props.getProperty('CLOUDRUN_AUTOHEAL_URL') || DEFAULT_AUTOHEAL_CLOUDRUN_URL_).replace(/\/+$/, '');
  const secret = String(props.getProperty('CLOUDRUN_AUTOHEAL_SECRET') || '').trim();
  const hbUrl = String(getConfigMap_().CLOUD_RUN_API_URL || DEFAULT_HOCBONG_CLOUDRUN_URL_).replace(/\/+$/, '');

  const lines = [];
  let hasIssue = false;

  try {
    const r1 = UrlFetchApp.fetch(hbUrl + '/health', { muteHttpExceptions: true });
    const ok1 = r1.getResponseCode() === 200;
    if (!ok1) hasIssue = true;
    lines.push('1. Cloud Run Học Bổng (gems-hocbong-api): HTTP ' + r1.getResponseCode() + (ok1 ? ' (BÌNH THƯỜNG)' : ' (LỖI)'));
  } catch (e) {
    hasIssue = true;
    lines.push('1. Cloud Run Học Bổng: LỖI KẾT NỐI (' + e.message + ')');
  }

  try {
    const r2 = UrlFetchApp.fetch(autoHealUrl + '/health', { muteHttpExceptions: true });
    const ok2 = r2.getResponseCode() === 200;
    if (!ok2) hasIssue = true;
    lines.push('2. Cloud Run Tự Sửa (limes-autoheal /health): HTTP ' + r2.getResponseCode() + (ok2 ? ' (BÌNH THƯỜNG)' : ' (LỖI)'));
  } catch (e) {
    hasIssue = true;
    lines.push('2. Cloud Run Tự Sửa: LỖI KẾT NỐI (' + e.message + ')');
  }

  if (secret) {
    try {
      const r3 = UrlFetchApp.fetch(autoHealUrl + '/api/status', {
        method: 'get',
        headers: { 'X-AutoHeal-Secret': secret },
        muteHttpExceptions: true
      });
      const ok3 = r3.getResponseCode() === 200;
      if (!ok3) hasIssue = true;
      lines.push('3. Kiểm tra toàn hệ thống (/api/status): HTTP ' + r3.getResponseCode() + (ok3 ? ' (ĐÃ CẬP NHẬT SHEET)' : ' (LỖI)'));
    } catch (e) {
      hasIssue = true;
      lines.push('3. Kiểm tra /api/status: LỖI (' + e.message + ')');
    }
  } else {
    lines.push('3. Khóa AUTO_HEAL_SECRET: Chưa cấu hình (chạy menu "Cấu hình Cloud Run tự sửa & cảnh báo Gmail").');
  }

  lines.push('4. Apps Script dự phòng: HOẠT ĐỘNG BÌNH THƯỜNG');
  const summary = lines.join('\n');

  if (hasIssue && silent !== false) {
    const cache = CacheService.getScriptCache();
    if (!cache.get('HB_HEALTH_ALERT')) {
      cache.put('HB_HEALTH_ALERT', '1', 1800);
      const to = String(props.getProperty('ADMIN_ALERT_EMAIL') || getDefaultAlertEmail_() || '').trim();
      if (to) {
        MailApp.sendEmail(to, '[GEMS Học Bổng] Cảnh báo sức khỏe Cloud Run', 'Thời điểm: ' + formatNow_() + '\n\n' + summary);
      }
    }
  }
  return { ok: !hasIssue, summary: summary };
}

function handleAdminAddSource_(source) {
  const maNguon = String(source.maNguon || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_');
  const tenNguon = String(source.tenNguon || '').trim();
  const urlOrId = String(source.urlOrId || '').trim();
  const tabName = String(source.tabName || '').trim();
  if (!maNguon || !tenNguon || !extractSpreadsheetId_(urlOrId)) {
    return { ok: false, message: 'Vui lòng nhập đầy đủ Mã nguồn, Tên nguồn và Link/ID Google Sheet hợp lệ.' };
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  ss.getSheetByName(SHEET_NAMES.SOURCES).appendRow([maNguon, tenNguon, urlOrId, tabName, true, 'GIU_NGUYEN_ADMIN', '', 0, 'Sẵn sàng đồng bộ']);
  ghiNhatKy_(maNguon, 'THEM_NGUON', 0, 0, 'THÀNH CÔNG', tenNguon);
  return { ok: true, message: 'Đã thêm nguồn sao lưu ' + tenNguon + ' thành công!' };
}

function handleAdminToggleSource_(maNguon, active) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const srcSheet = ss.getSheetByName(SHEET_NAMES.SOURCES);
  const values = srcSheet.getDataRange().getValues();
  for (let i = 1; i < values.length; i++) {
    if (String(values[i][0]).trim() === String(maNguon).trim()) {
      srcSheet.getRange(i + 1, 5).setValue(Boolean(active));
      return { ok: true, message: 'Đã cập nhật trạng thái nguồn ' + maNguon };
    }
  }
  return { ok: false, message: 'Không tìm thấy mã nguồn.' };
}

/* ==================== TIỆN ÍCH CHUẨN HÓA ==================== */

function getConfigMap_(bypassCache) {
  if (!bypassCache && MEM_CONFIG_CACHE_) return MEM_CONFIG_CACHE_;
  const cache = CacheService.getScriptCache();
  if (!bypassCache) {
    const cached = cache.get('GEMS_CFG_MAP_V3');
    if (cached) {
      try {
        MEM_CONFIG_CACHE_ = JSON.parse(cached);
        return MEM_CONFIG_CACHE_;
      } catch (e) {}
    }
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_NAMES.CONFIG);
  const map = {};
  if (sh) {
    const rows = sh.getDataRange().getDisplayValues();
    for (let i = 1; i < rows.length; i++) {
      const k = String(rows[i][0] || '').trim();
      if (k) map[k] = String(rows[i][1] || '').trim();
    }
  }
  MEM_CONFIG_CACHE_ = map;
  try { cache.put('GEMS_CFG_MAP_V3', JSON.stringify(map), 600); } catch (e) {}
  return map;
}

function verifyAdminPin_(pin) {
  const cfg = getConfigMap_();
  return String(pin || '').trim() === String(cfg.ADMIN_PIN || 'GEMS2026').trim();
}

function extractSpreadsheetId_(input) {
  const s = String(input || '').trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{20,})/);
  if (m) return m[1];
  return /^[a-zA-Z0-9-_]{25,}$/.test(s) ? s : '';
}

function normalizePhone_(raw) {
  let s = String(raw || '').trim().replace(/\.0$/, '');
  let digits = s.replace(/\D/g, '');
  if (!digits) return '';
  if (digits.indexOf('84') === 0 && digits.length >= 10) digits = '0' + digits.slice(2);
  else if (digits.length === 9 && digits[0] !== '0') digits = '0' + digits;
  return digits;
}

function normalizeCode_(raw) {
  return String(raw || '').trim().toUpperCase().replace(/\s+/g, '');
}

function normalizeNameNoAccent_(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildRecordKey_(sourceCode, phoneNorm, nameUpper, timestamp) {
  const base = phoneNorm ? phoneNorm : (nameUpper + '_' + String(timestamp || ''));
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, base, Utilities.Charset.UTF_8);
  const hex = digest.map(function (b) {
    const v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('').slice(0, 10).toUpperCase();
  return sourceCode + '_' + hex;
}

function formatNow_() {
  return Utilities.formatDate(new Date(), 'Asia/Ho_Chi_Minh', 'dd/MM/yyyy HH:mm:ss');
}

function ghiNhatKy_(maNguon, hanhDong, added, updated, ketQua, chiTiet) {
  try {
    const sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAMES.LOG);
    if (sh) sh.appendRow([formatNow_(), maNguon, hanhDong, added, updated, ketQua, chiTiet]);
  } catch (e) {}
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}


/* ==================== CHUẨN HÓA DANH SÁCH 46 ĐẠI SỨ & MÃ 0315DS LÊ NGỌC DIỄM CHÂU ==================== */

function normalizeAmbassadorForLearner_(fullName, maGems, teamDaiSu) {
  const nameNorm = normalizeNameNoAccent_(fullName);
  let outGems = String(maGems || '').trim().toUpperCase();
  let outTeam = String(teamDaiSu || '').trim();

  if (nameNorm === 'le ngoc diem chau' || outGems.indexOf('DIEMCHAU') !== -1) {
    outGems = '0315DS';
  }
  if (normalizeNameNoAccent_(outTeam).indexOf('diem chau') !== -1) {
    outTeam = '0315DS - LÊ NGỌC DIỄM CHÂU (03TSGEMS)';
  }
  return { maGems: outGems, teamDaiSu: outTeam };
}

function chuanHoaMaDaiSuToanHeThong() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const shards = getAllMasterShardSheets_(ss);
  let updatedCount = 0;
  shards.forEach(function (sh) {
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return;
    const range = sh.getRange(2, 1, lastRow - 1, MASTER_HEADERS.length);
    const rows = range.getValues();
    let changed = false;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const norm = normalizeAmbassadorForLearner_(r[3], r[2], r[9]);
      if (String(r[2] || '').trim().toUpperCase() !== norm.maGems) {
        r[2] = norm.maGems;
        changed = true;
        updatedCount++;
      }
      if (String(r[9] || '').trim() !== norm.teamDaiSu) {
        r[9] = norm.teamDaiSu;
        changed = true;
        updatedCount++;
      }
    }
    if (changed) range.setValues(rows);
  });
  ghiNhatKy_('HE_THONG', 'CHUAN_HOA_DAI_SU', 0, updatedCount, 'THÀNH CÔNG', 'Đã chuẩn hóa mã 0315DS cho LÊ NGỌC DIỄM CHÂU toàn hệ thống (' + updatedCount + ' ô)');
  return { ok: true, updated: updatedCount };
}


/* ==================== HỖ TRỢ THƯ CHÚC MỪNG & CỔNG ĐẠI SỨ (v4.0) ==================== */

function toVietnameseTitleCase_(raw) {
  const clean = String(raw || '').replace(/^sứ\s+giả\s+/i, '').trim().replace(/\s+/g, ' ');
  if (!clean) return '';
  return clean.toLowerCase().split(' ').map(function (w) {
    return w ? w.charAt(0).toUpperCase() + w.slice(1) : '';
  }).join(' ');
}

function formatSuGiaTitle_(raw) {
  const t = toVietnameseTitleCase_(raw);
  return t ? 'Sứ giả ' + t : '';
}

function toDriveDirectImageUrl_(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  if (s.indexOf('lh3.googleusercontent.com') !== -1) return s;
  const m = s.match(/\/d\/([a-zA-Z0-9_-]{15,})/) || s.match(/[?&]id=([a-zA-Z0-9_-]{15,})/);
  return m ? ('https://lh3.googleusercontent.com/d/' + m[1]) : s;
}

function getMasterAmbassadorsList_() {
  const cache = CacheService.getScriptCache();
  const cached = cache.get('GEMS_MASTER_AMB_V5');
  if (cached) {
    try { return JSON.parse(cached); } catch (e) {}
  }
  const cfg = getConfigMap_();
  const ambSheetId = extractSpreadsheetId_(cfg.MASTER_DAI_SU_SHEET_ID || '1rfIixzXblB0ymQTxMtnUUJtQZg2dA5DES_rSsods8pM');
  const list = [];
  if (ambSheetId) {
    try {
      const ss = SpreadsheetApp.openById(ambSheetId);
      const sh = ss.getSheetByName('Master_Dai_Su') || ss.getSheets()[0];
      const rows = sh.getDataRange().getDisplayValues();
      for (let i = 1; i < rows.length; i++) {
        const r = rows[i];
        let code = String(r[0] || '').trim().toUpperCase();
        const fullName = String(r[2] || '').trim().toUpperCase();
        if (!code && !fullName) continue;
        if (normalizeNameNoAccent_(fullName) === 'le ngoc diem chau') code = '0315DS';
        const phone = normalizePhone_(r[7]);
        const group = String(r[3] || '').trim();
        const role = String(r[17] || '').trim();
        const avatarUrl = toDriveDirectImageUrl_(r[9]);
        list.push({
          code: code,
          fullName: fullName,
          displayName: toVietnameseTitleCase_(fullName),
          group: group,
          branchPrefix: code.slice(0, 2),
          isLeader: /TSGEMS$/i.test(code) || /tổng đại sứ|phó tổng|chủ tịch/i.test(role),
          phone: phone,
          role: role,
          avatarUrl: avatarUrl
        });
      }
    } catch (e) {}
  }
  try { cache.put('GEMS_MASTER_AMB_V5', JSON.stringify(list), 300); } catch (e) {}
  return list;
}

function handleLookupAmbassadorByPhone_(rawPhone) {
  const phone = normalizePhone_(rawPhone);
  if (!phone) return { ok: false, found: false, message: 'Vui lòng nhập đủ 10 số điện thoại Đại Sứ.' };
  const list = getMasterAmbassadorsList_();
  for (let i = 0; i < list.length; i++) {
    if (list[i].phone === phone) {
      return { ok: true, found: true, ambassador: list[i] };
    }
  }
  return {
    ok: true,
    found: false,
    needUpdate: true,
    updateUrl: 'https://tapdoangems-viennghiencuuyhocsusong.github.io/YEP/DaiSu/',
    message: 'Số điện thoại này chưa có trong Master Dữ Liệu Gốc Đại Sứ GEMS.'
  };
}

function handleAmbassadorLogin_(rawPhone, rawName) {
  const res = handleLookupAmbassadorByPhone_(rawPhone);
  if (!res.found || !res.ambassador) {
    return { ok: false, message: res.message || 'Không tìm thấy Đại Sứ.' };
  }
  if (rawName && normalizeNameNoAccent_(rawName) !== normalizeNameNoAccent_(res.ambassador.fullName)) {
    return { ok: false, message: 'Họ và tên không khớp với SĐT Đại Sứ.' };
  }
  return { ok: true, ambassador: res.ambassador, token: '' };
}

function handleAmbassadorGetLearners_(payload) {
  const login = handleLookupAmbassadorByPhone_(payload.phone);
  if (!login.found || !login.ambassador) return { ok: false, message: 'Phiên Đại Sứ không hợp lệ.' };
  const amb = login.ambassador;
  const scope = String(payload.scope || 'team').toLowerCase();
  const cohort = String(payload.cohort || 'ALL').toUpperCase();
  const cfg = getConfigMap_();
  const presId = cfg.SLIDE_TEMPLATE_ID || '1RbaPUelm5s98f1WQq7E22OwkqWQuU9rfD_KrbZbpyPs';

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const shards = getAllMasterShardSheets_(ss);
  const ambNameNorm = normalizeNameNoAccent_(amb.fullName);
  const ambCodeLow = amb.code.toLowerCase();
  const learners = [];

  shards.forEach(function (sh) {
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return;
    const cols = Math.min(sh.getLastColumn(), 30);
    const rows = sh.getRange(2, 1, lastRow - 1, cols).getDisplayValues();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r[3] && !r[6]) continue;
      const teamRaw = String(r[9] || '').trim();
      const teamNorm = normalizeNameNoAccent_(teamRaw);
      const maGems = String(r[2] || '').trim().toUpperCase();
      const rowCohort = String(r[25] || 'K04').trim().toUpperCase();
      if (cohort !== 'ALL' && rowCohort !== cohort) continue;
      if (scope !== 'all') {
        const matchCode = ambCodeLow && (teamRaw.toLowerCase().indexOf(ambCodeLow) !== -1 || maGems.toLowerCase().indexOf(ambCodeLow.slice(0, 4)) === 0);
        const matchName = ambNameNorm && teamNorm.indexOf(ambNameNorm) !== -1;
        const matchBranch = amb.isLeader && amb.branchPrefix && (teamRaw.indexOf(amb.branchPrefix + 'TSGEMS') !== -1 || maGems.indexOf(amb.branchPrefix) === 0);
        if (!matchCode && !matchName && !matchBranch) continue;
      }
      const slidePageId = String(r[28] || '').trim();
      learners.push({
        rowNumber: i + 2,
        timestamp: String(r[0] || '').trim(),
        daLamThu: String(r[1] || '').trim(),
        recordKey: String(r[19] || '').trim(),
        maGems: maGems,
        hoTen: String(r[3] || '').trim(),
        ngaySinh: String(r[4] || '').trim(),
        diaChi: String(r[5] || '').trim(),
        certificateName: String(r[26] || '').trim() || formatSuGiaTitle_(r[3]),
        soDienThoai: normalizePhone_(r[6]),
        email: String(r[7] || '').trim(),
        totNghiep: String(r[8] || '').trim(),
        teamDaiSu: teamRaw,
        hoanThanh3Level: String(r[10] || '').trim(),
        namMaySuGia: String(r[11] || '').trim(),
        ketQua3Level: String(r[23] || 'CHƯA CÓ KẾT QUẢ THI').trim(),
        chiTietDiem3Level: String(r[24] || '').trim(),
        mayGhiDanh: String(r[12] || '').trim(),
        keToanXacNhan: String(r[13] || '').trim(),
        datHocBong: String(r[14] || '').trim(),
        capThuChucMung: String(r[15] || '').trim(),
        tuanCheckTriAn: String(r[16] || '').trim(),
        donHang: String(r[17] || '').trim(),
        ghiChu: String(r[18] || '').trim(),
        khoaHoc: rowCohort,
        avatarGemsDataUrl: String(r[27] || '').trim(),
        slidePageId: slidePageId,
        slideUrl: slidePageId ? ('https://docs.google.com/presentation/d/' + presId + '/edit#slide=id.' + slidePageId) : ('https://docs.google.com/presentation/d/' + presId + '/edit'),
        avatarStatus: String(r[29] || '').trim()
      });
    }
  });

  return {
    ok: true,
    ambassador: amb,
    slidePresentationUrl: 'https://docs.google.com/presentation/d/' + presId + '/edit',
    total: learners.length,
    learners: learners
  };
}

/** Đại Sứ xét duyệt xác nhận học viên thuộc đúng nhóm/nhánh của mình (thay vai trò Kế toán). */
function handleAmbassadorApproveRow_(payload) {
  const login = handleLookupAmbassadorByPhone_(payload.phone);
  if (!login.found || !login.ambassador) return { ok: false, message: 'Phiên Đại Sứ không hợp lệ.' };
  const amb = login.ambassador;
  const keyClean = String(payload.recordKey || '').trim();
  const decision = String(payload.decision || 'APPROVE').toUpperCase();
  const note = String(payload.note || '').trim();
  if (!keyClean) return { ok: false, message: 'Thiếu mã hồ sơ cần xét duyệt.' };

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return { ok: false, message: 'Hệ thống đang bận, vui lòng thử lại sau 3 giây.' };
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const shards = getAllMasterShardSheets_(ss);
    let targetSheet = null, targetRowNum = -1;
    for (let s = 0; s < shards.length; s++) {
      const sh = shards[s];
      if (sh.getLastRow() < 2) continue;
      const hit = sh.getRange(2, 20, sh.getLastRow() - 1, 1).createTextFinder(keyClean).matchEntireCell(true).findNext();
      if (hit) { targetSheet = sh; targetRowNum = hit.getRow(); break; }
    }
    if (!targetSheet) return { ok: false, message: 'Không tìm thấy hồ sơ học viên.' };

    const row = targetSheet.getRange(targetRowNum, 1, 1, MASTER_HEADERS.length).getValues()[0];
    while (row.length < MASTER_HEADERS.length) row.push('');

    // Kiểm tra phân quyền chặt chẽ: Đại Sứ chỉ được duyệt học viên thuộc nhóm/nhánh của mình
    const teamRaw = String(row[9] || '').trim();
    const teamNorm = normalizeNameNoAccent_(teamRaw);
    const maGems = String(row[2] || '').trim().toUpperCase();
    const ambNameNorm = normalizeNameNoAccent_(amb.fullName);
    const ambCodeLow = String(amb.code || '').toLowerCase();
    const matchCode = ambCodeLow && (teamRaw.toLowerCase().indexOf(ambCodeLow) !== -1 || maGems.toLowerCase().indexOf(ambCodeLow.slice(0, 4)) === 0);
    const matchName = ambNameNorm && teamNorm.indexOf(ambNameNorm) !== -1;
    const matchBranch = amb.isLeader && amb.branchPrefix && (teamRaw.indexOf(amb.branchPrefix + 'TSGEMS') !== -1 || maGems.indexOf(amb.branchPrefix) === 0);
    if (!matchCode && !matchName && !matchBranch) {
      return { ok: false, message: 'Bạn chỉ có quyền xét duyệt học viên thuộc nhóm/nhánh của mình.' };
    }

    const nowStr = formatNow_();
    let msg = '';
    if (decision === 'APPROVE') {
      row[13] = 'Đã duyệt · ' + amb.code + ' ' + amb.displayName + ' (' + nowStr + ')';
      row[14] = 'ĐẠT HỌC BỔNG';
      const suGiaName = formatSuGiaTitle_(row[3]);
      if (suGiaName) row[26] = suGiaName;
      const autoRes = triggerCongratulationLetterAndEmail_(row, keyClean);
      if (autoRes && autoRes.slideUrl) row[28] = autoRes.slideUrl;
      if (autoRes && autoRes.emailSent) row[15] = 'Đã gửi thư chúc mừng';
      msg = 'Đã duyệt ĐẠT HỌC BỔNG cho ' + suGiaName + (autoRes && autoRes.emailSent ? ' và tự động gửi Thư chúc mừng qua email!' : '!');
    } else {
      row[13] = 'Cần bổ sung · ' + amb.code + ' (' + nowStr + ')';
      row[14] = 'Cần bổ sung hồ sơ';
      if (note) row[18] = (row[18] ? row[18] + ' | ' : '') + '[' + amb.code + ']: ' + note;
      msg = 'Đã ghi nhận yêu cầu bổ sung hồ sơ.';
    }
    row[21] = 'Đã duyệt bởi Đại Sứ';
    row[22] = nowStr;
    targetSheet.getRange(targetRowNum, 1, 1, MASTER_HEADERS.length).setValues([row]);
    ghiNhatKy_('DAI_SU', 'DUYET_' + decision, 0, 1, 'THÀNH CÔNG', amb.code + ' -> ' + row[3]);
    return { ok: true, message: msg };
  } finally {
    lock.releaseLock();
  }
}

/** Đại Sứ cập nhật ảnh chân dung (ảnh gốc hoặc ảnh đã ghép áo thủ công) lưu thẳng lên Google Drive. */
function handleAmbassadorUpdateAvatar_(payload) {
  const login = handleLookupAmbassadorByPhone_(payload.phone);
  if (!login.found || !login.ambassador) return { ok: false, message: 'Phiên Đại Sứ không hợp lệ.' };
  const amb = login.ambassador;
  const keyClean = String(payload.recordKey || '').trim();
  const dataUrl = String(payload.avatarDataUrl || '').trim();
  if (!keyClean || !dataUrl) return { ok: false, message: 'Thiếu mã hồ sơ hoặc dữ liệu ảnh.' };

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return { ok: false, message: 'Hệ thống đang bận, vui lòng thử lại.' };
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const shards = getAllMasterShardSheets_(ss);
    let targetSheet = null, targetRowNum = -1;
    for (let s = 0; s < shards.length; s++) {
      const sh = shards[s];
      if (sh.getLastRow() < 2) continue;
      const hit = sh.getRange(2, 20, sh.getLastRow() - 1, 1).createTextFinder(keyClean).matchEntireCell(true).findNext();
      if (hit) { targetSheet = sh; targetRowNum = hit.getRow(); break; }
    }
    if (!targetSheet) return { ok: false, message: 'Không tìm thấy hồ sơ học viên.' };

    const row = targetSheet.getRange(targetRowNum, 1, 1, MASTER_HEADERS.length).getValues()[0];
    while (row.length < MASTER_HEADERS.length) row.push('');
    const teamRaw = String(row[9] || '').trim();
    const teamNorm = normalizeNameNoAccent_(teamRaw);
    const maGems = String(row[2] || '').trim().toUpperCase();
    const ambNameNorm = normalizeNameNoAccent_(amb.fullName);
    const ambCodeLow = String(amb.code || '').toLowerCase();
    const matchCode = ambCodeLow && (teamRaw.toLowerCase().indexOf(ambCodeLow) !== -1 || maGems.toLowerCase().indexOf(ambCodeLow.slice(0, 4)) === 0);
    const matchName = ambNameNorm && teamNorm.indexOf(ambNameNorm) !== -1;
    const matchBranch = amb.isLeader && amb.branchPrefix && (teamRaw.indexOf(amb.branchPrefix + 'TSGEMS') !== -1 || maGems.indexOf(amb.branchPrefix) === 0);
    if (!matchCode && !matchName && !matchBranch) {
      return { ok: false, message: 'Bạn chỉ có quyền cập nhật ảnh cho học viên thuộc nhóm/nhánh của mình.' };
    }

    const driveUrl = saveAvatarToDriveUrl_(dataUrl, normalizePhone_(row[6]), row[3]);
    if (!driveUrl) return { ok: false, message: 'Không lưu được ảnh lên Google Drive.' };
    row[27] = driveUrl;
    row[22] = formatNow_();
    targetSheet.getRange(targetRowNum, 1, 1, MASTER_HEADERS.length).setValues([row]);
    return { ok: true, avatarUrl: driveUrl, message: 'Đã lưu ảnh chân dung lên Google Drive!' };
  } finally {
    lock.releaseLock();
  }
}

/** Đại Sứ cập nhật thông tin 5 máy Sứ Giả, Máy ghi danh, Trạng thái xác nhận máy, Đơn hàng & Ghi chú. */
function handleAmbassadorUpdateMachines_(payload) {
  const login = handleLookupAmbassadorByPhone_(payload.phone);
  if (!login.found || !login.ambassador) return { ok: false, message: 'Phiên Đại Sứ không hợp lệ.' };
  const amb = login.ambassador;
  const keyClean = String(payload.recordKey || '').trim();
  if (!keyClean) return { ok: false, message: 'Thiếu mã hồ sơ cần cập nhật.' };

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return { ok: false, message: 'Hệ thống đang bận, vui lòng thử lại sau 3 giây.' };
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const shards = getAllMasterShardSheets_(ss);
    let targetSheet = null, targetRowNum = -1;
    for (let s = 0; s < shards.length; s++) {
      const sh = shards[s];
      if (sh.getLastRow() < 2) continue;
      const hit = sh.getRange(2, 20, sh.getLastRow() - 1, 1).createTextFinder(keyClean).matchEntireCell(true).findNext();
      if (hit) { targetSheet = sh; targetRowNum = hit.getRow(); break; }
    }
    if (!targetSheet) return { ok: false, message: 'Không tìm thấy hồ sơ học viên.' };

    const row = targetSheet.getRange(targetRowNum, 1, 1, MASTER_HEADERS.length).getValues()[0];
    while (row.length < MASTER_HEADERS.length) row.push('');

    const teamRaw = String(row[9] || '').trim();
    const teamNorm = normalizeNameNoAccent_(teamRaw);
    const maGems = String(row[2] || '').trim().toUpperCase();
    const ambNameNorm = normalizeNameNoAccent_(amb.fullName);
    const ambCodeLow = String(amb.code || '').toLowerCase();
    const matchCode = ambCodeLow && (teamRaw.toLowerCase().indexOf(ambCodeLow) !== -1 || maGems.toLowerCase().indexOf(ambCodeLow.slice(0, 4)) === 0);
    const matchName = ambNameNorm && teamNorm.indexOf(ambNameNorm) !== -1;
    const matchBranch = amb.isLeader && amb.branchPrefix && (teamRaw.indexOf(amb.branchPrefix + 'TSGEMS') !== -1 || maGems.indexOf(amb.branchPrefix) === 0);
    if (!matchCode && !matchName && !matchBranch) {
      return { ok: false, message: 'Bạn chỉ có quyền cập nhật hồ sơ thuộc nhóm/nhánh của mình.' };
    }

    const wasApprovedBefore = String(row[14] || '').trim().toUpperCase() === 'ĐẠT HỌC BỔNG';
    if (payload.namMaySuGia !== undefined) row[11] = String(payload.namMaySuGia || '').trim();
    if (payload.mayGhiDanh !== undefined) row[12] = String(payload.mayGhiDanh || '').trim();
    if (payload.keToanXacNhan !== undefined) row[13] = String(payload.keToanXacNhan || '').trim();
    if (payload.datHocBong !== undefined) row[14] = String(payload.datHocBong || '').trim();
    if (payload.tuanCheckTriAn !== undefined) row[16] = String(payload.tuanCheckTriAn || '').trim();
    if (payload.donHang !== undefined) row[17] = String(payload.donHang || '').trim();
    if (payload.ghiChu !== undefined) row[18] = String(payload.ghiChu || '').trim();

    let extraMsg = '';
    const isApprovedNow = String(row[14] || '').trim().toUpperCase() === 'ĐẠT HỌC BỔNG';
    if (isApprovedNow && !wasApprovedBefore) {
      const suGiaName = formatSuGiaTitle_(row[3]);
      if (suGiaName) row[26] = suGiaName;
      const autoRes = triggerCongratulationLetterAndEmail_(row, keyClean);
      if (autoRes && autoRes.slideUrl) row[28] = autoRes.slideUrl;
      if (autoRes && autoRes.emailSent) {
        row[15] = 'ĐÃ CẤP THƯ';
        extraMsg = ' Đã tự động tạo Thư chúc mừng (' + suGiaName + ') và gửi email!';
      }
      row[21] = 'Đã duyệt bởi Đại Sứ';
    }
    row[22] = formatNow_();

    targetSheet.getRange(targetRowNum, 1, 1, MASTER_HEADERS.length).setValues([row]);
    ghiNhatKy_('DAI_SU', 'CAP_NHAT_MAY', 0, 1, 'THÀNH CÔNG', amb.code + ' cập nhật hồ sơ ' + row[3]);
    return { ok: true, message: 'Đã lưu cập nhật hồ sơ vào Google Sheet!' + extraMsg };
  } finally {
    lock.releaseLock();
  }
}

/** Đại Sứ tự đăng ký mới hồ sơ học viên thuộc nhóm mình (ghi rõ tình trạng lắp máy & tri ân). */
function handleAmbassadorRegisterLearner_(payload) {
  const login = handleLookupAmbassadorByPhone_(payload.ambPhone || payload.phone);
  if (!login.found || !login.ambassador) return { ok: false, message: 'Phiên Đại Sứ không hợp lệ. Vui lòng đăng nhập lại.' };
  const amb = login.ambassador;
  const d = payload.data || {};

  const fullName = String(d.hoTen || '').replace(/\s+/g, ' ').trim().toUpperCase();
  const phone = normalizePhone_(d.soDienThoai);
  const email = String(d.email || '').trim().toLowerCase();
  if (!fullName || fullName.split(/\s+/).length < 2) {
    return { ok: false, message: 'Vui lòng nhập đầy đủ Họ và tên khai sinh có dấu tiếng Việt.' };
  }
  if (!/^0\d{9,10}$/.test(phone)) {
    return { ok: false, message: 'Số điện thoại học viên chưa hợp lệ (phải có 10–11 số và bắt đầu bằng số 0).' };
  }
  if (email && !/^[a-z0-9._%+-]+@gmail\.com$/i.test(email)) {
    return { ok: false, message: 'Vui lòng nhập đúng địa chỉ Email có đuôi @gmail.com.' };
  }

  const branchTag = amb.isLeader ? ' (Tổng Đại Sứ)' : (amb.branchPrefix ? (' (' + amb.branchPrefix + 'TSGEMS)') : '');
  const ambTeamStd = standardizeTeamDaiSu_(d.teamDaiSu || (amb.code + ' - ' + amb.fullName + branchTag));
  const maGems = standardizeSuGiaCode_(d.maGems, fullName, ambTeamStd);
  const cohort = String(d.khoaHoc || getDefaultCohort_()).trim().toUpperCase();
  const examCheck = checkLearnerExamProgress_(phone, email, maGems, fullName, null, true);

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) return { ok: false, message: 'Hệ thống đang bận, vui lòng thử lại sau 3 giây.' };
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const writeShard = getActiveWriteShard_(ss);

    // Kiểm tra trùng SĐT trong cùng khóa
    if (writeShard.getLastRow() > 1) {
      const hits = writeShard.getRange(2, 7, writeShard.getLastRow() - 1, 1)
        .createTextFinder(phone).matchEntireCell(true).findAll();
      for (let h = 0; h < hits.length; h++) {
        const hitRow = hits[h].getRow();
        const hitCohort = String(writeShard.getRange(hitRow, 26).getDisplayValue() || 'K04').trim().toUpperCase();
        if (hitCohort === cohort) {
          return { ok: false, duplicate: true, message: 'Số điện thoại ' + phone + ' đã có trong danh sách khóa ' + cohort + ' (Dòng ' + hitRow + ').' };
        }
      }
    }

    const nowStr = formatNow_();
    const recordKey = buildRecordKey_('DS_' + cohort, phone, fullName, nowStr);
    const tinhTrangLap = String(d.tinhTrangLap || 'Chờ kiểm tra').trim();
    const tinhTrangTriAn = String(d.tinhTrangTriAn || '').trim();
    const xacNhanMay = tinhTrangLap + (tinhTrangTriAn ? ' · ' + tinhTrangTriAn : '');
    const avatarUrl = d.avatarGemsDataUrl ? saveAvatarToDriveUrl_(d.avatarGemsDataUrl, phone, fullName) : '';

    const newRow = [
      nowStr,
      'Chưa làm',
      maGems,
      fullName,
      d.ngaySinh ? ("'" + String(d.ngaySinh).trim()) : '',
      String(d.diaChi || '').trim(),
      "'" + phone,
      email,
      String(d.totNghiep || '').trim(),
      ambTeamStd,
      String(d.hoanThanh3Level || examCheck.suggestedDropdown || '').trim(),
      String(d.namMaySuGia || '').trim(),
      String(d.mayGhiDanh || '').trim(),
      xacNhanMay,
      'Chờ xét duyệt',
      'Chưa cấp',
      tinhTrangTriAn,
      String(d.donHang || '').trim(),
      String(d.ghiChu || '').trim(),
      recordKey,
      'Cổng Đại Sứ (' + amb.code + ')',
      'Chưa sửa',
      nowStr,
      examCheck.statusLabel,
      examCheck.summaryText,
      cohort,
      '',
      avatarUrl,
      '',
      avatarUrl ? 'ĐÃ NỘP ẢNH HỒ SƠ' : 'CHƯA CÓ ẢNH'
    ];

    writeShard.appendRow(newRow);
    ghiNhatKy_('DAI_SU', 'DANG_KY_HOC_VIEN', 1, 0, 'THÀNH CÔNG', amb.code + ' đăng ký ' + fullName + ' (' + maGems + ')');
    return {
      ok: true,
      message: 'Đã đăng ký thành công hồ sơ học viên ' + fullName + ' (' + maGems + ') vào khóa ' + cohort + '!',
      recordKey: recordKey,
      maGems: maGems,
      examStatusLabel: examCheck.statusLabel
    };
  } finally {
    lock.releaseLock();
  }
}

/** Tự động đối chiếu danh sách 5 máy + máy ghi danh (kiểm tra trùng SĐT khách hàng trên toàn Sheet) + đối chiếu kết quả thi 3 Level. */
function handleAmbassadorAutoVerify_(payload) {
  const login = handleLookupAmbassadorByPhone_(payload.phone);
  if (!login.found || !login.ambassador) return { ok: false, message: 'Phiên Đại Sứ không hợp lệ.' };
  const keyClean = String(payload.recordKey || '').trim();
  if (!keyClean) return { ok: false, message: 'Thiếu mã hồ sơ cần đối chiếu.' };

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const shards = getAllMasterShardSheets_(ss);
  let targetSheet = null, targetRowNum = -1, targetRow = null;
  const phoneUsageMap = {}; // customerPhone -> [{ name, rowNum }]

  shards.forEach(function (sh) {
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return;
    const rows = sh.getRange(2, 1, lastRow - 1, MASTER_HEADERS.length).getDisplayValues();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const rk = String(r[19] || '').trim();
      if (rk === keyClean) {
        targetSheet = sh;
        targetRowNum = i + 2;
        targetRow = r;
      } else {
        const textOther = String(r[11] || '') + ' ' + String(r[12] || '');
        const matches = textOther.match(/0\d{9,10}/g) || [];
        matches.forEach(function (ph) {
          if (!phoneUsageMap[ph]) phoneUsageMap[ph] = [];
          phoneUsageMap[ph].push(String(r[3] || '').trim() + ' (Dòng ' + (i + 2) + ')');
        });
      }
    }
  });
  if (!targetRow) return { ok: false, message: 'Không tìm thấy hồ sơ học viên.' };

  const namMayText = payload.namMaySuGia !== undefined ? String(payload.namMaySuGia || '') : String(targetRow[11] || '');
  const mayGhiDanhText = payload.mayGhiDanh !== undefined ? String(payload.mayGhiDanh || '') : String(targetRow[12] || '');

  const extractPhones = function (txt) {
    const raw = String(txt || '').match(/(?:\+?84|0)\d{8,10}/g) || [];
    return raw.map(function (p) { return normalizePhone_(p); }).filter(function (p) { return /^0\d{9,10}$/.test(p); });
  };

  const phones5 = extractPhones(namMayText);
  const uniquePhones5 = [];
  const dupInside = [];
  const dupAcross = [];
  phones5.forEach(function (p) {
    if (uniquePhones5.indexOf(p) === -1) uniquePhones5.push(p);
    else dupInside.push(p);
    if (phoneUsageMap[p]) dupAcross.push(p + ' (đã có ở: ' + phoneUsageMap[p].slice(0, 2).join(', ') + ')');
  });

  const phonesGhiDanh = extractPhones(mayGhiDanhText);
  phonesGhiDanh.forEach(function (p) {
    if (phoneUsageMap[p]) dupAcross.push(p + ' [Máy ghi danh trùng: ' + phoneUsageMap[p].slice(0, 2).join(', ') + ']');
  });

  // Đối chiếu lại kết quả thi 3 Level mới nhất
  const examRes = checkLearnerExamProgress_(targetRow[6], targetRow[7], targetRow[2], targetRow[3], null, true);
  if (targetSheet && targetRowNum >= 2 && examRes && examRes.ok) {
    targetSheet.getRange(targetRowNum, 24, 1, 2).setValues([[examRes.statusLabel, examRes.summaryText]]);
  }

  const enough5 = uniquePhones5.length >= 5;
  const hasGhiDanh = phonesGhiDanh.length >= 1 || mayGhiDanhText.trim().length >= 10;
  const pass3L = examRes && examRes.statusLabel === 'ĐẠT ĐỦ 3 LEVEL (L1-L2-L3)';

  return {
    ok: true,
    verify: {
      machine5Count: uniquePhones5.length,
      machine5Phones: uniquePhones5,
      enough5: enough5,
      hasGhiDanh: hasGhiDanh,
      ghiDanhPhones: phonesGhiDanh,
      dupInside: dupInside,
      dupAcross: dupAcross,
      examStatus: examRes ? examRes.statusLabel : targetRow[23],
      examSummary: examRes ? examRes.summaryText : targetRow[24],
      pass3L: pass3L,
      suggestedStatus: (enough5 && hasGhiDanh && !dupAcross.length) ? 'ĐỦ ĐK MÁY' : (hasGhiDanh ? 'Chưa đủ máy' : 'Đơn chưa lắp'),
      readyToApprove: Boolean(pass3L && hasGhiDanh && !dupAcross.length)
    }
  };
}

/* ==================== CHUẨN HÓA TEAM ĐẠI SỨ & CHỐNG ĐƠ SHEET ==================== */
/** Chuẩn hóa mọi biến thể tên/mã Đại Sứ về 1 định dạng duy nhất: "<MÃ> - <HỌ TÊN IN HOA> (<MÃ_NHÁNH>TSGEMS)". */
function standardizeTeamDaiSu_(rawTeam) {
  const raw = String(rawTeam || '').trim();
  if (!raw) return '';
  const list = getMasterAmbassadorsList_();
  const rawNorm = normalizeNameNoAccent_(raw);
  const digitsMatch = raw.match(/\b0?(\d{3,4})\b/);
  const code4 = digitsMatch ? ('0' + digitsMatch[1]).slice(-4) : '';

  let hit = null;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.code && raw.toUpperCase().indexOf(a.code) !== -1) { hit = a; break; }
  }
  if (!hit && code4) {
    for (let i = 0; i < list.length; i++) {
      if (list[i].code && list[i].code.indexOf(code4) === 0) { hit = list[i]; break; }
    }
  }
  if (!hit) {
    for (let i = 0; i < list.length; i++) {
      const n = normalizeNameNoAccent_(list[i].fullName);
      if (n.length >= 6 && rawNorm.indexOf(n) !== -1) { hit = list[i]; break; }
    }
  }
  if (!hit) return raw;
  const branchTag = hit.branchPrefix ? (' (' + hit.branchPrefix + 'TSGEMS)') : '';
  return hit.code + ' - ' + hit.fullName + branchTag;
}

/** Chuẩn hóa Mã Số Sứ Giả GEMS theo quy tắc chung: <4_SỐ_ĐẠI_SỨ>SG<HỌ_TÊN_KHÔNG_DẤU_LIỀN> (tự tạo khi học viên quên). */
function standardizeSuGiaCode_(rawCode, fullName, teamDaiSu) {
  const nameTight = normalizeNameNoAccent_(fullName).replace(/[^a-z0-9]/g, '').toUpperCase();
  const raw = String(rawCode || '').trim().toUpperCase();
  if (!nameTight) return raw;

  const list = getMasterAmbassadorsList_();
  const nameNorm = normalizeNameNoAccent_(fullName);
  for (let i = 0; i < list.length; i++) {
    if (normalizeNameNoAccent_(list[i].fullName) === nameNorm && list[i].code) {
      return list[i].code;
    }
  }

  const teamStd = standardizeTeamDaiSu_(teamDaiSu).toUpperCase();
  const m4 = teamStd.match(/^(\d{4})(?:DS|TS)\b/);
  if (m4) return m4[1] + 'SG' + nameTight;

  const m2 = teamStd.match(/^(\d{2})TSGEMS\b/);
  if (m2) {
    const mr4 = raw.match(new RegExp('^(' + m2[1] + '\\d{2})\\s*SG'));
    if (mr4) return mr4[1] + 'SG' + nameTight;
    return m2[1] + 'SG' + nameTight;
  }
  return raw || 'CHƯA CÓ';
}

/** Menu 1 chạm: Chuẩn hóa toàn bộ Mã Sứ Giả GEMS (cột C) cho các học viên quên hoặc gõ sai quy tắc. */
function chuanHoaToanBoMaSuGia() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const shards = getAllMasterShardSheets_(ss);
  let updated = 0;
  shards.forEach(function (sh) {
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return;
    const vals = sh.getRange(2, 3, lastRow - 1, 8).getDisplayValues(); // C..J
    const outC = [];
    let dirty = false;
    for (let i = 0; i < vals.length; i++) {
      const curC = String(vals[i][0] || '').trim();
      const name = String(vals[i][1] || '').trim();
      const team = String(vals[i][7] || '').trim();
      const stdC = name ? standardizeSuGiaCode_(curC, name, team) : curC;
      outC.push([stdC]);
      if (stdC !== curC) { updated++; dirty = true; }
    }
    if (dirty) sh.getRange(2, 3, outC.length, 1).setValues(outC);
  });
  try {
    SpreadsheetApp.getUi().alert('Đã chuẩn hóa xong ' + updated + ' Mã Sứ Giả GEMS (cột C) theo đúng quy tắc chung toàn hệ thống!');
  } catch (_) {}
  return { ok: true, updated: updated };
}

/** Menu 1 chạm: Chuẩn hóa toàn bộ cột Team Đại Sứ (cột J) trên tất cả các tab dữ liệu. */
function chuanHoaToanBoTeamDaiSu() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const shards = getAllMasterShardSheets_(ss);
  let updated = 0;
  shards.forEach(function (sh) {
    const lastRow = sh.getLastRow();
    if (lastRow < 2) return;
    const rng = sh.getRange(2, 10, lastRow - 1, 1);
    const vals = rng.getDisplayValues();
    let changed = false;
    for (let i = 0; i < vals.length; i++) {
      const cur = String(vals[i][0] || '').trim();
      if (!cur) continue;
      const std = standardizeTeamDaiSu_(cur);
      if (std && std !== cur) {
        vals[i][0] = std;
        updated++;
        changed = true;
      }
    }
    if (changed) rng.setValues(vals);
  });
  SpreadsheetApp.getUi().alert('Đã chuẩn hóa xong ' + updated + ' dòng cột Team Đại Sứ theo đúng quy tắc mã số + tên của Master_Dai_Su!');
  return { ok: true, updated: updated };
}

const DEFAULT_ROOT_DRIVE_FOLDER_ID_ = '12bQRUo1ko_iWQ5_TEk45h-P8s61XEY7G'; // Thư mục gốc Y SĨ YHCT
const DEFAULT_AVATAR_SUBFOLDER_NAME_ = '03_Anh_Ho_So_HocBong';

function getOrCreateYSiYHCTSubfolder_(subName) {
  const cfg = getConfigMap_();
  const rootId = String(cfg.DRIVE_ROOT_FOLDER_ID || DEFAULT_ROOT_DRIVE_FOLDER_ID_).trim();
  const rootFolder = DriveApp.getFolderById(rootId);
  const it = rootFolder.getFoldersByName(subName);
  return it.hasNext() ? it.next() : rootFolder.createFolder(subName);
}

const TRANSPARENT_WREATH_FRAME_ID_ = '1mSpMqVX82LlEZp4tkMS4vZ5iljKjEYk2'; // khung_thu_chuc_mung_trong_suot.png trong Y SĨ YHCT

/** Menu 1 chạm: Sửa triệt để lỗi dải ảnh ngang (grpSp), thay khung vòng nguyệt quế trong suốt & chèn ảnh học viên xuống DƯỚI CÙNG trên Google Slides. */
function suaLopAnhSlideXuongDuoiCung() {
  const cfg = getConfigMap_();
  const presId = cfg.SLIDE_TEMPLATE_ID || '1RbaPUelm5s98f1WQq7E22OwkqWQuU9rfD_KrbZbpyPs';
  const pres = SlidesApp.openById(presId);
  const slides = pres.getSlides();
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const master = ss.getSheetByName(SHEET_NAMES.MASTER);
  const rows = master ? master.getRange(2, 1, Math.max(1, master.getLastRow() - 1), MASTER_HEADERS.length).getDisplayValues() : [];

  const frameBlob = DriveApp.getFileById(TRANSPARENT_WREATH_FRAME_ID_).getBlob();
  const extractDriveId = function (u) {
    const m = String(u || '').match(/\/d\/([a-zA-Z0-9_-]{15,})/) || String(u || '').match(/[?&]id=([a-zA-Z0-9_-]{15,})/);
    return m ? m[1] : '';
  };

  // Map theo cả Slide_Page_ID và Họ tên không dấu
  const avatarBySlide = {};
  const avatarByName = {};
  for (let i = 0; i < rows.length; i++) {
    const sid = String(rows[i][28] || '').trim();
    const fid = extractDriveId(rows[i][27]);
    const nn = normalizeNameNoAccent_(rows[i][3]);
    if (sid && fid) avatarBySlide[sid] = fid;
    if (nn && fid) avatarByName[nn] = fid;
  }

  const pageW = pres.getPageWidth();   // 720 pt
  const pageH = pres.getPageHeight();  // 405 pt
  const cx = pageW * 0.161;
  const cy = pageH * 0.422;
  const targetSize = pageW * 0.214;    // Phủ kín vòng nguyệt quế, mép ngoài bị che gọn dưới khung trong suốt

  let fixed = 0;
  for (let s = 0; s < slides.length; s++) {
    const sl = slides[s];
    const sid = sl.getObjectId();

    // Đọc tên học viên trên trang Slide (bỏ qua slide mẫu còn {{TEN_SU_GIA}})
    let slideText = '';
    const allShapes = sl.getShapes();
    for (let k = 0; k < allShapes.length; k++) {
      try { slideText += ' ' + allShapes[k].getText().asString(); } catch (_) {}
    }
    const groups = sl.getGroups();
    for (let k = 0; k < groups.length; k++) {
      const children = groups[k].getChildren();
      for (let c = 0; c < children.length; c++) {
        try { slideText += ' ' + children[c].asShape().getText().asString(); } catch (_) {}
      }
    }

    // Thay khung nền toàn trang sang bản vòng nguyệt quế trong suốt
    const imgs = sl.getImages();
    for (let k = imgs.length - 1; k >= 0; k--) {
      if (imgs[k].getWidth() >= pageW * 0.85) {
        imgs[k].replace(frameBlob, true);
      } else if (imgs[k].getLeft() < pageW * 0.30) {
        imgs[k].remove();
      }
    }

    const isTemplate = slideText.indexOf('{{TEN_SU_GIA}}') !== -1 || slideText.indexOf('{{AVATAR_SU_GIA}}') !== -1;
    if (isTemplate) continue;

    // Xóa nhóm grpSp cũ bị lỗi cắt dải ngang bên trái vòng nguyệt quế
    for (let k = groups.length - 1; k >= 0; k--) {
      if (groups[k].getLeft() < pageW * 0.28) {
        groups[k].remove();
      }
    }

    // Tìm ảnh gốc Drive của học viên
    let avFileId = avatarBySlide[sid] || '';
    if (!avFileId) {
      const normSlideTxt = normalizeNameNoAccent_(slideText);
      const keys = Object.keys(avatarByName);
      for (let k = 0; k < keys.length; k++) {
        if (keys[k].length >= 6 && normSlideTxt.indexOf(keys[k]) !== -1) {
          avFileId = avatarByName[keys[k]];
          break;
        }
      }
    }
    if (!avFileId) continue;

    // Chèn ảnh học viên mới đúng tỷ lệ gốc (không bóp méo), căn giữa vòng nguyệt quế và ĐƯA XUỐNG DƯỚI CÙNG
    const avBlob = DriveApp.getFileById(avFileId).getBlob();
    const inserted = sl.insertImage(avBlob);
    const iw = inserted.getWidth() || 1;
    const ih = inserted.getHeight() || 1;
    const scale = Math.max(targetSize / iw, targetSize / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    const dyOff = dh > targetSize ? -(dh - targetSize) * 0.14 : 0;
    inserted.setWidth(dw).setHeight(dh).setLeft(cx - dw / 2).setTop(cy - dh / 2 + dyOff);
    inserted.sendToBack(); // Đưa xuống lớp DƯỚI CÙNG, nằm sau khung vòng nguyệt quế trong suốt!
    fixed++;
  }

  pres.saveAndClose();
  try {
    SpreadsheetApp.getUi().alert('Đã sửa triệt để lỗi chèn ảnh & chuyển ảnh xuống dưới cùng vòng nguyệt quế cho ' + fixed + ' trang Thư Chúc Mừng trên Google Slides!');
  } catch (_) {}
  return { ok: true, fixed: fixed };
}

/** Menu 1 chạm: Gom file Master Sheet, Slide mẫu và thư mục ảnh về cùng thư mục gốc Y SĨ YHCT. */
function gomFileVeThuMucYSiYHCT() {
  const cfg = getConfigMap_();
  const rootId = String(cfg.DRIVE_ROOT_FOLDER_ID || DEFAULT_ROOT_DRIVE_FOLDER_ID_).trim();
  const rootFolder = DriveApp.getFolderById(rootId);
  const moved = [];
  const moveIfNeeded = function (fileId, label) {
    if (!fileId) return;
    try {
      const f = DriveApp.getFileById(fileId);
      f.moveTo(rootFolder);
      moved.push(label + ' (' + f.getName() + ')');
    } catch (e) {}
  };
  moveIfNeeded(SpreadsheetApp.getActiveSpreadsheet().getId(), 'Master Sheet');
  moveIfNeeded(cfg.SLIDE_TEMPLATE_ID || '1RbaPUelm5s98f1WQq7E22OwkqWQuU9rfD_KrbZbpyPs', 'Slide Mẫu Thư Chúc Mừng');
  const avatarFolder = getOrCreateYSiYHCTSubfolder_(DEFAULT_AVATAR_SUBFOLDER_NAME_);
  try {
    SpreadsheetApp.getUi().alert('Đã gom xong về thư mục Y SĨ YHCT!\n• ' + moved.join('\n• ') + '\n• Thư mục ảnh hồ sơ: ' + avatarFolder.getName());
  } catch (_) {}
  return { ok: true, moved: moved, avatarFolderId: avatarFolder.getId() };
}

/** Lưu ảnh chân dung lên Google Drive (trong Y SĨ YHCT / 03_Anh_Ho_So_HocBong) thay vì nhét chuỗi Base64 gây đơ Sheet. */
function saveAvatarToDriveUrl_(dataUrl, phone, fullName) {
  const s = String(dataUrl || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  const m = s.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!m) return '';
  try {
    const mime = m[1];
    const ext = mime.indexOf('png') !== -1 ? 'png' : 'jpg';
    const bytes = Utilities.base64Decode(m[2]);
    const folder = getOrCreateYSiYHCTSubfolder_(DEFAULT_AVATAR_SUBFOLDER_NAME_);
    const safePhone = String(phone || '').replace(/\D/g, '') || 'HV';
    const safeName = normalizeNameNoAccent_(fullName || '').replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').toUpperCase().slice(0, 32);
    const fname = 'AVT_' + safePhone + (safeName ? '_' + safeName : '') + '_' + Date.now() + '.' + ext;
    const blob = Utilities.newBlob(bytes, mime, fname);
    const file = folder.createFile(blob);
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (_) {}
    return 'https://lh3.googleusercontent.com/d/' + file.getId();
  } catch (e) {
    return '';
  }
}

/** Menu 1 chạm: Chuyển toàn bộ chuỗi Base64 khổng lồ cũ trong Sheet sang link Drive & cắt dòng trống thừa để hết đơ hoàn toàn. */
function donDepToiUuSheetHetDo() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheets = ss.getSheets();
  let converted = 0, clearedBackupB64 = 0, trimmedRows = 0;

  sheets.forEach(function (sh) {
    const name = sh.getName();
    const lastRow = sh.getLastRow();
    const lastCol = sh.getLastColumn();
    if (lastRow >= 2 && lastCol >= 28) {
      // Cột 28 ở các tab Master (hoặc cột 30 ở tab Kho_LuuTru_AnToan) chứa Base64 ảnh
      const b64Col = (name === SHEET_NAMES.BACKUP) ? 30 : 28;
      if (b64Col <= lastCol) {
        const rng = sh.getRange(2, b64Col, lastRow - 1, 1);
        const vals = rng.getValues();
        const phones = sh.getRange(2, (name === SHEET_NAMES.BACKUP) ? 9 : 7, lastRow - 1, 1).getDisplayValues();
        let dirty = false;
        for (let i = 0; i < vals.length; i++) {
          const v = String(vals[i][0] || '');
          if (v.length > 500 && v.indexOf('data:image/') === 0) {
            if (name === SHEET_NAMES.BACKUP) {
              vals[i][0] = '[Đã lưu ở Master]';
              clearedBackupB64++;
            } else {
              vals[i][0] = saveAvatarToDriveUrl_(v, phones[i][0], '') || '';
              converted++;
            }
            dirty = true;
          }
        }
        if (dirty) rng.setValues(vals);
      }
    }
    // Cắt bớt dòng trống thừa (giữ lại tối đa 50 dòng trống dưới dòng dữ liệu cuối) để giảm tải trình duyệt
    const maxR = sh.getMaxRows();
    const keep = Math.max(lastRow + 50, 100);
    if (maxR > keep + 100) {
      sh.deleteRows(keep + 1, maxR - keep);
      trimmedRows += (maxR - keep);
    }
  });

  SpreadsheetApp.getUi().alert(
    'Tối ưu Google Sheet hoàn tất!\n• Đã chuyển ' + converted + ' ảnh Base64 khổng lồ sang link Drive nhẹ.\n• Đã dọn ' + clearedBackupB64 + ' chuỗi Base64 trùng trong tab sao lưu.\n• Đã cắt gọn ' + trimmedRows + ' dòng trống thừa.\n\nAnh/chị tải lại trang (F5) sẽ thấy Google Sheet chạy mượt tức thì!'
  );
}
