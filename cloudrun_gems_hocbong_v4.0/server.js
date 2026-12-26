'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const sharp = require('sharp');
const { google } = require('googleapis');
const { GoogleGenAI } = require('@google/genai');

const app = express();
app.use(cors({ origin: true, credentials: false }));
app.use(express.json({ limit: '15mb' }));

const PORT = Number(process.env.PORT || 8080);
const GEMINI_API_KEY = String(process.env.GEMINI_API_KEY || '').trim();
const MASTER_SHEET_ID = String(process.env.MASTER_SHEET_ID || '1nomtddEor_Y2fIrXnWEXfSP8hAa1_eREmhOu3h-DO2A').trim();
const MASTER_DAI_SU_SHEET_ID = String(process.env.MASTER_DAI_SU_SHEET_ID || '1rfIixzXblB0ymQTxMtnUUJtQZg2dA5DES_rSsods8pM').trim();
const SLIDE_TEMPLATE_ID = String(process.env.SLIDE_TEMPLATE_ID || '1RbaPUelm5s98f1WQq7E22OwkqWQuU9rfD_KrbZbpyPs').trim();
const AUTH_SECRET = String(process.env.AUTH_SECRET || 'GEMS_HOCBONG_SECRET_2026').trim();
const DEFAULT_IMAGE_MODEL = String(process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image').trim();
const DEFAULT_TEXT_MODEL = String(process.env.GEMINI_TEXT_MODEL || 'gemini-3.5-flash-lite').trim();

const POLO_SHIRT_PATH = path.join(__dirname, 'assets', 'ao_gems_polo_goc.png');
const POLO_SHIRT_B64 = fs.existsSync(POLO_SHIRT_PATH) ? fs.readFileSync(POLO_SHIRT_PATH).toString('base64') : '';

const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;

// Google Auth (Service Account ADC trên Cloud Run)
const googleAuth = new google.auth.GoogleAuth({
  scopes: [
    'https://www.googleapis.com/auth/spreadsheets',
    'https://www.googleapis.com/auth/presentations',
    'https://www.googleapis.com/auth/drive.readonly'
  ]
});

let sheetsClient = null;
let slidesClient = null;
async function getGoogleClients() {
  if (!sheetsClient || !slidesClient) {
    const authClient = await googleAuth.getClient();
    sheetsClient = google.sheets({ version: 'v4', auth: authClient });
    slidesClient = google.slides({ version: 'v1', auth: authClient });
  }
  return { sheets: sheetsClient, slides: slidesClient };
}

// Chỉ cache Master Đại Sứ & Cấu hình 60 giây; KHÔNG cache RAM cho danh sách học viên (luôn live 100%)
let ambCache = { ts: 0, list: [] };
let cfgCache = { ts: 0, map: {} };
const tempAvatarCache = new Map(); // Lưu tạm ảnh vừa tạo 15 phút để Google Slides API tải tức thì

/* ==================== TIỆN ÍCH CHUẨN HÓA TIẾNG VIỆT ==================== */

function normalizePhone(raw) {
  let digits = String(raw || '').trim().replace(/\.0$/, '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('84') && digits.length >= 10) digits = '0' + digits.slice(2);
  else if (digits.length === 9 && !digits.startsWith('0')) digits = '0' + digits;
  return digits;
}

function removeAccents(str) {
  return String(str || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function toVietnameseTitleCase(raw) {
  const clean = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!clean) return '';
  return clean
    .toLocaleLowerCase('vi-VN')
    .split(' ')
    .map(w => (w ? w.charAt(0).toLocaleUpperCase('vi-VN') + w.slice(1) : ''))
    .join(' ');
}

function formatSuGiaCertificateName(rawName) {
  const clean = String(rawName || '').replace(/^sứ\s+giả\s+/i, '').trim();
  const title = toVietnameseTitleCase(clean);
  return title ? `Sứ giả ${title}` : '';
}

function signToken(payloadObj) {
  const body = Buffer.from(JSON.stringify({ ...payloadObj, exp: Date.now() + 12 * 3600 * 1000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(body).digest('base64url');
  if (sig !== expected) return null;
  try {
    const obj = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!obj.exp || obj.exp < Date.now()) return null;
    return obj;
  } catch {
    return null;
  }
}

async function getConfigMap() {
  if (Date.now() - cfgCache.ts < 60000 && Object.keys(cfgCache.map).length > 0) {
    return cfgCache.map;
  }
  try {
    const { sheets } = await getGoogleClients();
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId: MASTER_SHEET_ID,
      range: 'CauHinh_HeThong!A2:B60'
    });
    const map = {};
    (res.data.values || []).forEach(r => {
      if (r[0]) map[String(r[0]).trim()] = String(r[1] || '').trim();
    });
    cfgCache = { ts: Date.now(), map };
    return map;
  } catch {
    return cfgCache.map || {};
  }
}

async function getMasterAmbassadors() {
  if (Date.now() - ambCache.ts < 60000 && ambCache.list.length > 0) {
    return ambCache.list;
  }
  const { sheets } = await getGoogleClients();
  const cfg = await getConfigMap();
  const ambSheetId = cfg.MASTER_DAI_SU_SHEET_ID || MASTER_DAI_SU_SHEET_ID;
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: ambSheetId,
    range: 'Master_Dai_Su!A1:R200'
  });
  const rows = res.data.values || [];
  if (rows.length < 2) return [];
  const hdr = rows[0].map(h => String(h || '').trim());
  const idxCode = hdr.findIndex(h => /Mã rút gọn/i.test(h));
  const idxFullCode = hdr.findIndex(h => /Mã nhân viên/i.test(h));
  const idxName = hdr.findIndex(h => /Họ và tên/i.test(h));
  const idxGroup = hdr.findIndex(h => /Cụm|Nhóm/i.test(h));
  const idxPhone = hdr.findIndex(h => /Số điện thoại/i.test(h));
  const idxEmail = hdr.findIndex(h => /Email/i.test(h));
  const idxRole = hdr.findIndex(h => /Vai trò|Cấp bậc/i.test(h));

  const list = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    let code = String(r[idxCode >= 0 ? idxCode : 0] || '').trim().toUpperCase();
    const fullName = String(r[idxName >= 0 ? idxName : 2] || '').trim().toUpperCase();
    if (!code && !fullName) continue;
    // Chuẩn hóa mã mới 0315DS cho Lê Ngọc Diễm Châu
    if (removeAccents(fullName) === 'le ngoc diem chau') code = '0315DS';
    const phone = normalizePhone(r[idxPhone >= 0 ? idxPhone : 7]);
    const group = String(r[idxGroup >= 0 ? idxGroup : 3] || '').trim();
    const role = String(r[idxRole >= 0 ? idxRole : 17] || '').trim();
    const branchPrefix = code.slice(0, 2);
    list.push({
      code,
      fullCode: String(r[idxFullCode >= 0 ? idxFullCode : 1] || code).trim().toUpperCase(),
      fullName,
      displayName: toVietnameseTitleCase(fullName),
      group,
      branchPrefix,
      isLeader: /TSGEMS$/i.test(code) || /tổng đại sứ|phó tổng|chủ tịch/i.test(role),
      phone,
      email: String(r[idxEmail >= 0 ? idxEmail : 8] || '').trim().toLowerCase(),
      role
    });
  }
  ambCache = { ts: Date.now(), list };
  return list;
}

/* ==================== 1. HEALTH CHECK ==================== */

app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'gems-hocbong-api', version: '4.0.0', hasGemini: Boolean(ai) });
});

/* ==================== 2. KIỂM TRA CHÍNH TẢ TIẾNG VIỆT & CHUYỂN CHỮ IN THƯỜNG CÓ DẤU ==================== */

app.post('/api/spellcheck-name', async (req, res) => {
  try {
    const rawName = String(req.body?.fullName || '').trim();
    if (!rawName) return res.status(400).json({ ok: false, message: 'Vui lòng nhập Họ và tên.' });

    const localTitle = toVietnameseTitleCase(rawName);
    if (!ai) {
      return res.json({
        ok: true,
        correctedName: localTitle,
        certificateName: formatSuGiaCertificateName(localTitle),
        hasSuggestion: localTitle !== rawName,
        note: 'Đã tự động chuẩn hóa chữ in thường có dấu (Title Case).'
      });
    }

    const cfg = await getConfigMap();
    const textModel = cfg.GEMINI_TEXT_MODEL || DEFAULT_TEXT_MODEL;
    const prompt = [
      'Bạn là chuyên gia kiểm tra chính tả Họ và Tên tiếng Việt cho giấy chứng nhận/Thư Chúc Mừng.',
      `Họ và tên người dùng nhập: "${rawName}"`,
      'Yêu cầu:',
      '1. Sửa lỗi chính tả tiếng Việt, thêm dấu đúng nếu thiếu dấu rõ ràng (ví dụ: "NGUYEN THI MY LE" -> "Nguyễn Thị Mỹ Lệ", "duong thi quynh" -> "Dương Thị Quỳnh").',
      '2. Chuyển đúng sang chữ in thường có dấu kiểu viết hoa chữ cái đầu mỗi từ (Title Case). KHÔNG viết toàn bộ IN HOA.',
      '3. Chỉ trả về đúng JSON hợp lệ dạng: {"correctedName": "...", "changed": true/false, "note": "..."} không kèm markdown.'
    ].join('\n');

    const response = await ai.models.generateContent({
      model: textModel,
      contents: prompt,
      config: { temperature: 0.1 }
    });

    const txt = String(response.text || '').replace(/```json|```/g, '').trim();
    let parsed = null;
    try { parsed = JSON.parse(txt); } catch {}
    const finalName = toVietnameseTitleCase((parsed && parsed.correctedName) || localTitle);
    res.json({
      ok: true,
      correctedName: finalName,
      certificateName: formatSuGiaCertificateName(finalName),
      hasSuggestion: removeAccents(finalName) !== removeAccents(rawName) || finalName !== rawName,
      note: (parsed && parsed.note) || 'Họ và tên đã được kiểm tra chính tả tiếng Việt chuẩn.'
    });
  } catch (err) {
    const fallback = toVietnameseTitleCase(req.body?.fullName || '');
    res.json({
      ok: true,
      correctedName: fallback,
      certificateName: formatSuGiaCertificateName(fallback),
      hasSuggestion: false,
      note: 'Đã chuẩn hóa sang chữ in thường có dấu.'
    });
  }
});

/* ==================== 3. TỰ ĐỘNG CHUYỂN ẢNH CHÂN DUNG SANG MẶC ÁO POLO GEMS (GEMINI) ==================== */

app.post('/api/generate-gems-avatar', async (req, res) => {
  try {
    const { imageBase64, mimeType = 'image/jpeg', fullName = '' } = req.body || {};
    if (!imageBase64) {
      return res.status(400).json({ ok: false, message: 'Vui lòng tải lên ảnh chân dung rõ mặt.' });
    }
    if (!ai) {
      return res.status(503).json({ ok: false, message: 'Máy chủ chưa cấu hình GEMINI_API_KEY.' });
    }

    const cleanB64 = String(imageBase64).replace(/^data:image\/\w+;base64,/, '');
    const cfg = await getConfigMap();
    const imageModel = cfg.GEMINI_IMAGE_MODEL || DEFAULT_IMAGE_MODEL;

    const parts = [
      {
        text: [
          'Edit the person in the first portrait photo so they are wearing the exact white GEMS polo shirt shown in the second reference image.',
          'CRITICAL REQUIREMENTS:',
          '- Preserve 100% of the person\'s real face, facial identity, eyes, nose, mouth, skin tone, hair, glasses (if any), and natural warm smile from photo 1.',
          '- Replace only their clothing with the crisp white collared polo shirt from photo 2, keeping the exact light-blue and gold double trim on the collar and sleeves and the round blue-and-gold GEMS ("GEM ECO SYSTEM") logo clearly visible on the left chest.',
          '- Use a clean, soft warm cream/off-white professional studio portrait backdrop with natural soft lighting, framed as a centered head-and-shoulders portrait (1:1 square) suitable for a circular golden laurel wreath frame.',
          '- Photorealistic studio portrait quality, no text overlay, no extra artifacts.'
        ].join('\n')
      },
      { inlineData: { mimeType, data: cleanB64 } }
    ];

    if (POLO_SHIRT_B64) {
      parts.push({ inlineData: { mimeType: 'image/png', data: POLO_SHIRT_B64 } });
    }

    const response = await ai.models.generateContent({
      model: imageModel,
      contents: [{ role: 'user', parts }],
      config: { responseModalities: ['IMAGE', 'TEXT'] }
    });

    let outImgB64 = '';
    const candidates = response.candidates || [];
    for (const cand of candidates) {
      for (const p of (cand.content?.parts || [])) {
        if (p.inlineData && p.inlineData.data) {
          outImgB64 = p.inlineData.data;
          break;
        }
      }
      if (outImgB64) break;
    }

    if (!outImgB64) {
      return res.status(502).json({ ok: false, message: 'AI chưa tạo được ảnh mặc áo GEMS. Vui lòng chọn ảnh chân dung sáng rõ hơn và thử lại.' });
    }

    const rawBuf = Buffer.from(outImgB64, 'base64');

    // Bản nén chuẩn <= 42,000 ký tự để lưu trực tiếp vào Google Sheet (không lỗi quota Drive)
    let sheetBuf = await sharp(rawBuf).resize(300, 300, { fit: 'cover', position: 'attention' }).jpeg({ quality: 78, mozjpeg: true }).toBuffer();
    let avatarDataUrl = `data:image/jpeg;base64,${sheetBuf.toString('base64')}`;
    if (avatarDataUrl.length > 44000) {
      sheetBuf = await sharp(rawBuf).resize(260, 260, { fit: 'cover', position: 'attention' }).jpeg({ quality: 68, mozjpeg: true }).toBuffer();
      avatarDataUrl = `data:image/jpeg;base64,${sheetBuf.toString('base64')}`;
    }

    // Bản nét 720x720 cho xem trước & ghép Thư Chúc Mừng tức thì
    const hdBuf = await sharp(rawBuf).resize(720, 720, { fit: 'cover', position: 'attention' }).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
    const hdDataUrl = `data:image/jpeg;base64,${hdBuf.toString('base64')}`;

    const tempKey = crypto.randomBytes(10).toString('hex');
    tempAvatarCache.set(tempKey, { buf: hdBuf, ts: Date.now() });
    // Dọn rác bộ nhớ tạm > 20 phút
    for (const [k, v] of tempAvatarCache.entries()) {
      if (Date.now() - v.ts > 20 * 60 * 1000) tempAvatarCache.delete(k);
    }

    res.json({
      ok: true,
      tempKey,
      certificateName: formatSuGiaCertificateName(fullName),
      avatarDataUrl,
      hdDataUrl
    });
  } catch (err) {
    console.error('generate-gems-avatar error:', err);
    res.status(500).json({ ok: false, message: 'Không thể xử lý đổi áo GEMS lúc này: ' + err.message });
  }
});

/* ==================== 4. PHỤC VỤ ẢNH AVATAR TỪ CLOUD RUN (CHO GOOGLE SLIDES & WEB) ==================== */

app.get('/api/avatar-image/:key.jpg', async (req, res) => {
  try {
    const key = String(req.params.key || '').trim();
    if (tempAvatarCache.has(key)) {
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=3600');
      return res.send(tempAvatarCache.get(key).buf);
    }

    const { sheets } = await getGoogleClients();
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: MASTER_SHEET_ID,
      range: 'DanhSach_K04_Master!A2:AD50000'
    });
    const rows = resp.data.values || [];
    const keyClean = removeAccents(key);
    let foundDataUrl = '';
    for (const r of rows) {
      const recKey = String(r[19] || '').trim();
      const phone = normalizePhone(r[6]);
      const nameNorm = removeAccents(r[3]);
      if (recKey === key || phone === key || (keyClean && nameNorm === keyClean)) {
        if (r[27] && String(r[27]).startsWith('data:image/')) {
          foundDataUrl = String(r[27]);
          break;
        }
      }
    }
    if (!foundDataUrl) return res.status(404).send('Not found');
    const b64 = foundDataUrl.replace(/^data:image\/\w+;base64,/, '');
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(Buffer.from(b64, 'base64'));
  } catch (err) {
    res.status(500).send(err.message);
  }
});

/* ==================== 5. TẠO & LƯU THƯ CHÚC MỪNG LÊN GOOGLE SLIDES ==================== */

app.post('/api/create-certificate-slide', async (req, res) => {
  try {
    const { recordKey = '', phone = '', fullName = '', avatarDataUrl = '', tempKey = '' } = req.body || {};
    const certName = formatSuGiaCertificateName(fullName);
    if (!certName) return res.status(400).json({ ok: false, message: 'Thiếu Họ và tên học viên.' });

    const { sheets, slides } = await getGoogleClients();
    const cfg = await getConfigMap();
    const presId = cfg.SLIDE_TEMPLATE_ID || SLIDE_TEMPLATE_ID;

    // 1. Lấy Slide 1 mẫu từ Google Slides
    const pres = await slides.presentations.get({ presentationId: presId });
    const templateSlide = (pres.data.slides || [])[0];
    if (!templateSlide) {
      return res.status(500).json({ ok: false, message: 'Không tìm thấy Slide mẫu trong Google Slides.' });
    }

    // 2. Nhân bản Slide 1 cho học viên mới
    const newPageId = 'GEMS_SLIDE_' + crypto.randomBytes(6).toString('hex');
    const dupResp = await slides.presentations.batchUpdate({
      presentationId: presId,
      requestBody: {
        requests: [{
          duplicateObject: {
            objectId: templateSlide.objectId,
            objectIds: { [templateSlide.objectId]: newPageId }
          }
        }]
      }
    });

    const createdSlideId = dupResp.data.replies?.[0]?.duplicateObject?.objectId || newPageId;

    // 3. Thay thế placeholder {{TEN_SU_GIA}} bằng "Sứ giả <Họ và tên chữ in thường có dấu>"
    //    và chèn ảnh avatar GEMS vào vòng nguyệt quế (nếu có)
    const batchRequests = [
      {
        replaceAllText: {
          pageObjectIds: [createdSlideId],
          containsText: { text: '{{TEN_SU_GIA}}', matchCase: false },
          replaceText: certName
        }
      }
    ];

    // Chuẩn bị URL HTTPS công khai trên Cloud Run để Google Slides API tải ảnh avatar
    const imgKey = tempKey || recordKey || normalizePhone(phone);
    if (avatarDataUrl && !tempAvatarCache.has(imgKey)) {
      const b64 = String(avatarDataUrl).replace(/^data:image\/\w+;base64,/, '');
      tempAvatarCache.set(imgKey, { buf: Buffer.from(b64, 'base64'), ts: Date.now() });
    }

    const host = req.get('host');
    const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
    const publicImgUrl = imgKey ? `${proto}://${host}/api/avatar-image/${encodeURIComponent(imgKey)}.jpg?v=${Date.now()}` : '';

    if (publicImgUrl) {
      batchRequests.push({
        replaceAllShapesWithImage: {
          pageObjectIds: [createdSlideId],
          imageUrl: publicImgUrl,
          imageReplaceMethod: 'CENTER_CROP',
          containsText: { text: '{{AVATAR_SU_GIA}}', matchCase: false }
        }
      });
    }

    await slides.presentations.batchUpdate({
      presentationId: presId,
      requestBody: { requests: batchRequests }
    });

    const slideUrl = `https://docs.google.com/presentation/d/${presId}/edit#slide=id.${createdSlideId}`;

    // 4. Ghi ngược Ten_Thu_Chuc_Mung, Avatar_GEMS_DataUrl, Slide_Page_ID vào DanhSach_K04_Master (cột AA:AD)
    const phoneNorm = normalizePhone(phone);
    const nameNorm = removeAccents(fullName);
    const readRes = await sheets.spreadsheets.values.get({
      spreadsheetId: MASTER_SHEET_ID,
      range: 'DanhSach_K04_Master!A2:AD50000'
    });
    const rows = readRes.data.values || [];
    let matchedRowNum = -1;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if ((recordKey && String(r[19] || '').trim() === recordKey) ||
          (phoneNorm && normalizePhone(r[6]) === phoneNorm) ||
          (nameNorm && removeAccents(r[3]) === nameNorm)) {
        matchedRowNum = i + 2;
        break;
      }
    }

    if (matchedRowNum > 0) {
      const safeAvatar = avatarDataUrl && avatarDataUrl.length <= 48000 ? avatarDataUrl : (rows[matchedRowNum - 2][27] || '');
      await sheets.spreadsheets.values.update({
        spreadsheetId: MASTER_SHEET_ID,
        range: `DanhSach_K04_Master!AA${matchedRowNum}:AD${matchedRowNum}`,
        valueInputOption: 'RAW',
        requestBody: {
          values: [[certName, safeAvatar, createdSlideId, safeAvatar ? 'ĐÃ TẠO ÁO GEMS + SLIDE' : 'ĐÃ TẠO SLIDE']]
        }
      });
    }

    res.json({
      ok: true,
      certificateName: certName,
      slidePageId: createdSlideId,
      slideUrl,
      message: `Đã tạo và lưu Thư Chúc Mừng cho ${certName} trên Google Slides!`
    });
  } catch (err) {
    console.error('create-certificate-slide error:', err);
    res.status(500).json({ ok: false, message: 'Không thể lưu Thư Chúc Mừng lên Google Slides: ' + err.message });
  }
});

/* ==================== 6. ĐĂNG NHẬP ĐẠI SỨ BẰNG SĐT -> TỰ ĐỘNG ĐIỀN HỌ TÊN & TẢI THƯ CHÚC MỪNG ==================== */

app.get('/api/ambassador/lookup-phone', async (req, res) => {
  try {
    const phone = normalizePhone(req.query.phone);
    if (!phone || phone.length < 9) {
      return res.json({ ok: false, found: false, message: 'Vui lòng nhập đủ 10 số điện thoại Đại Sứ.' });
    }
    const list = await getMasterAmbassadors();
    const amb = list.find(a => a.phone === phone);
    if (!amb) {
      return res.json({
        ok: true,
        found: false,
        needUpdate: true,
        updateUrl: 'https://tapdoangems-viennghiencuuyhocsusong.github.io/YEP/DaiSu/',
        message: 'Số điện thoại này chưa có trong Master Dữ Liệu Gốc Đại Sứ GEMS. Vui lòng cập nhật hồ sơ Đại Sứ trước.'
      });
    }
    res.json({
      ok: true,
      found: true,
      ambassador: {
        code: amb.code,
        fullName: amb.fullName,
        displayName: amb.displayName,
        group: amb.group,
        role: amb.role,
        isLeader: amb.isLeader
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.post('/api/ambassador/login', async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);
    const fullName = String(req.body?.fullName || '').trim();
    if (!phone) return res.status(400).json({ ok: false, message: 'Vui lòng nhập Số điện thoại Đại Sứ.' });

    const list = await getMasterAmbassadors();
    const amb = list.find(a => a.phone === phone);
    if (!amb) {
      return res.status(404).json({
        ok: false,
        needUpdate: true,
        updateUrl: 'https://tapdoangems-viennghiencuuyhocsusong.github.io/YEP/DaiSu/',
        message: 'Không tìm thấy số điện thoại trong hệ thống Đại Sứ GEMS.'
      });
    }
    if (fullName && removeAccents(fullName) !== removeAccents(amb.fullName)) {
      return res.status(403).json({ ok: false, message: 'Họ và tên không khớp với Số điện thoại Đại Sứ đã đăng ký.' });
    }

    const token = signToken({
      code: amb.code,
      fullName: amb.fullName,
      displayName: amb.displayName,
      group: amb.group,
      branchPrefix: amb.branchPrefix,
      isLeader: amb.isLeader,
      phone: amb.phone
    });

    res.json({ ok: true, token, ambassador: amb });
  } catch (err) {
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.get('/api/ambassador/learners', async (req, res) => {
  try {
    const authHeader = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const amb = verifyToken(authHeader || String(req.query.token || ''));
    if (!amb) return res.status(401).json({ ok: false, message: 'Phiên đăng nhập Đại Sứ đã hết hạn. Vui lòng đăng nhập lại.' });

    const scope = String(req.query.scope || 'team').toLowerCase(); // 'team' | 'all'
    const cohort = String(req.query.cohort || 'ALL').toUpperCase();
    const qNorm = removeAccents(req.query.q || '');

    const { sheets } = await getGoogleClients();
    const cfg = await getConfigMap();
    const presId = cfg.SLIDE_TEMPLATE_ID || SLIDE_TEMPLATE_ID;

    // Đọc LIVE trực tiếp từ Google Sheet Master (không cache RAM cho học viên)
    const resp = await sheets.spreadsheets.values.get({
      spreadsheetId: MASTER_SHEET_ID,
      range: 'DanhSach_K04_Master!A2:AD50000'
    });
    const rows = resp.data.values || [];
    const ambNameNorm = removeAccents(amb.fullName);
    const ambCodeLow = amb.code.toLowerCase();

    const learners = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (!r[3] && !r[6]) continue;

      const teamRaw = String(r[9] || '').trim();
      const teamNorm = removeAccents(teamRaw);
      const maGems = String(r[2] || '').trim().toUpperCase();
      const rowCohort = String(r[25] || 'K04').trim().toUpperCase();

      if (cohort !== 'ALL' && rowCohort !== cohort) continue;

      if (scope !== 'all') {
        const matchCode = ambCodeLow && (teamRaw.toLowerCase().includes(ambCodeLow) || maGems.toLowerCase().startsWith(ambCodeLow.slice(0, 4)));
        const matchName = ambNameNorm && teamNorm.includes(ambNameNorm);
        const matchBranch = amb.isLeader && amb.branchPrefix && (teamRaw.includes(amb.branchPrefix + 'TSGEMS') || maGems.startsWith(amb.branchPrefix));
        if (!matchCode && !matchName && !matchBranch) continue;
      }

      const hoTenUpper = String(r[3] || '').trim();
      const certName = String(r[26] || '').trim() || formatSuGiaCertificateName(hoTenUpper);
      const slidePageId = String(r[28] || '').trim();

      if (qNorm) {
        const hay = removeAccents(`${hoTenUpper} ${certName} ${r[6] || ''} ${r[7] || ''} ${maGems} ${teamRaw}`);
        if (!hay.includes(qNorm)) continue;
      }

      learners.push({
        rowNumber: i + 2,
        recordKey: String(r[19] || '').trim(),
        maGems,
        hoTen: hoTenUpper,
        certificateName: certName,
        soDienThoai: normalizePhone(r[6]),
        email: String(r[7] || '').trim(),
        teamDaiSu: teamRaw,
        ketQua3Level: String(r[23] || 'CHƯA CÓ KẾT QUẢ THI').trim(),
        datHocBong: String(r[14] || '').trim(),
        capThuChucMung: String(r[15] || '').trim(),
        khoaHoc: rowCohort,
        avatarGemsDataUrl: String(r[27] || '').trim(),
        slidePageId,
        slideUrl: slidePageId ? `https://docs.google.com/presentation/d/${presId}/edit#slide=id.${slidePageId}` : `https://docs.google.com/presentation/d/${presId}/edit`,
        avatarStatus: String(r[29] || '').trim()
      });
    }

    res.json({
      ok: true,
      ambassador: amb,
      slidePresentationUrl: `https://docs.google.com/presentation/d/${presId}/edit`,
      total: learners.length,
      learners
    });
  } catch (err) {
    console.error('ambassador/learners error:', err);
    res.status(500).json({ ok: false, message: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`GEMS Hoc Bong Cloud Run API v4.0 listening on port ${PORT}`);
});
