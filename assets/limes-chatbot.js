/* LIMES Exam Web Chatbot Widget v2.3.0 — Sửa mở thẳng Zalo OA & Hotline trên điện thoại / iframe Google Sites */
(function () {
  'use strict';
  if (window.__LIMES_CHATBOT_LOADED__) return;
  window.__LIMES_CHATBOT_LOADED__ = true;

  var scriptEl = document.currentScript || document.querySelector('script[src*="limes-chatbot.js"]');
  var LEVEL = (scriptEl && scriptEl.getAttribute('data-level')) || (typeof window.TEST_LEVEL === 'string' ? window.TEST_LEVEL : 'Level');
  var LV_NUM = (LEVEL.match(/\d+/) || [''])[0] || '';
  var LV_CODE = LV_NUM ? 'LV' + LV_NUM : 'LV';
  var ZALO_URL = 'https://zalo.me/3283218464434473668';
  var HOTLINE_TEL = '0972972817';
  var HOTLINE_DISPLAY = '0972 972 817';
  var ASSETS_BASE = ((scriptEl && scriptEl.getAttribute('data-assets')) || '../assets').replace(/\/+$/, '');
  var LOGO_URL = ASSETS_BASE + '/favicon.png';
  var ZALO_ICON_URL = ASSETS_BASE + '/zalo.png';
  var KB_URL = ASSETS_BASE + '/limes-kb.json?v=2.2';
  var AUTOHEAL_WEB_URL = 'https://limes-autoheal-z573zhtvaq-as.a.run.app/api/web-chat';
  var IN_FRAME = false;
  try { IN_FRAME = window.self !== window.top; } catch (_) { IN_FRAME = true; }
  var IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile|Zalo/i.test(navigator.userAgent || '');
  var ZALO_TARGET = (IN_FRAME || IS_MOBILE) ? '_top' : '_blank';

  var KB_DATA = null;
  var KB_PROMISE = null;
  var STOP_WORDS = {
    la:1, gi:1, cho:1, hoi:1, ve:1, cua:1, co:1, khong:1, duoc:1, nhu:1, the:1, nao:1,
    toi:1, em:1, con:1, minh:1, xin:1, hay:1, giup:1, muon:1, tim:1, xem:1, voi:1, va:1,
    cac:1, nhung:1, mot:1, tai:1, sao:1, bi:1, khi:1, nay:1, do:1, o:1, dau:1, tren:1,
    trong:1, de:1, ma:1, thi:1, a:1, nhe:1, nha:1, gui:1, link:1, video:1, youtube:1, bai:1, giang:1
  };

  function loadKb() {
    if (KB_DATA) return Promise.resolve(KB_DATA);
    if (!KB_PROMISE) {
      KB_PROMISE = fetch(KB_URL)
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (d) {
            (d.videos || []).forEach(function (v) { v._nt = norm(v.t); v._ns = norm(v.s); });
            (d.docs || []).forEach(function (x) { x._nt = norm(x.t); x._ns = norm(x.s + ' ' + (x.g || []).join(' ')); });
            (d.faqs || []).forEach(function (f) { f._nq = norm(f.q); f._na = norm(f.a); });
            KB_DATA = d;
          }
          return KB_DATA;
        })
        .catch(function () { return null; });
    }
    return KB_PROMISE;
  }
  loadKb();

  function tokenize(q) {
    return norm(q).split(/[^a-z0-9]+/).filter(function (w) { return w.length >= 2 && !STOP_WORDS[w]; });
  }

  function searchKb(rawQuery) {
    if (!KB_DATA) return { videos: [], docs: [], faq: null };
    var nq = norm(rawQuery);
    var tokens = tokenize(rawQuery);
    if (!tokens.length) {
      // Nếu học viên chỉ hỏi chung "video youtube" / "bài giảng" -> trả 3 video mới nhất
      if (/video|youtube|bai giang|kenh/.test(nq)) {
        return { videos: (KB_DATA.videos || []).slice(0, 3), docs: [], faq: null };
      }
      return { videos: [], docs: [], faq: null };
    }

    // Tạo các cụm 2 từ liên tiếp (bigrams) để tăng độ chính xác tiếng Việt (vd: "giac ngu", "uong nuoc", "mo mau")
    var bigrams = [];
    for (var i = 0; i < tokens.length - 1; i++) bigrams.push(tokens[i] + ' ' + tokens[i + 1]);

    function scoreItem(nt, ns) {
      var sc = 0;
      if (nq.length >= 4 && nt.indexOf(nq) >= 0) sc += 16;
      for (var b = 0; b < bigrams.length; b++) {
        if (nt.indexOf(bigrams[b]) >= 0) sc += 9;
        else if (ns.indexOf(bigrams[b]) >= 0) sc += 4;
      }
      var hit = 0;
      for (var k = 0; k < tokens.length; k++) {
        var w = tokens[k];
        if (nt.indexOf(w) >= 0) { sc += 4; hit++; }
        else if (ns.indexOf(w) >= 0) { sc += 1.5; hit++; }
      }
      if (tokens.length >= 2 && hit >= 2) sc += 3;
      return sc;
    }

    var videosScored = (KB_DATA.videos || [])
      .map(function (v) { return { item: v, sc: scoreItem(v._nt, v._ns) }; })
      .filter(function (x) { return x.sc >= 4; })
      .sort(function (a, b) { return b.sc - a.sc; });
    var videos = videosScored.slice(0, 3).map(function (x) { return x.item; });
    var topVideoSc = videosScored.length ? videosScored[0].sc : 0;

    var docsScored = (KB_DATA.docs || [])
      .map(function (d) { return { item: d, sc: scoreItem(d._nt, d._ns) }; })
      .filter(function (x) { return x.sc >= 6; })
      .sort(function (a, b) { return b.sc - a.sc; });
    var docs = docsScored.slice(0, 2).map(function (x) { return x.item; });
    var topDocSc = docsScored.length ? docsScored[0].sc : 0;

    var faqHit = null, bestFaq = 0;
    (KB_DATA.faqs || []).forEach(function (f) {
      var sc = scoreItem(f._nq, f._na);
      if (sc > bestFaq && sc >= 10) { bestFaq = sc; faqHit = f; }
    });

    return { videos: videos, docs: docs, faq: faqHit, topVideoSc: topVideoSc, topDocSc: topDocSc, topFaqSc: bestFaq };
  }

  function norm(s) {
    return String(s || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[đĐ]/g, 'd')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      .trim();
  }

  function escHtml(s) {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function nowTime() {
    var d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function formatMsg(text) {
    return escHtml(text)
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|\n)_([^_\n]+)_(?=\n|$)/g, '$1<em style="color:#5a7288;font-size:13.5px">$2</em>')
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
      .replace(/\n/g, '<br>');
  }

  function getReply(raw) {
    var q = norm(raw);

    if (/so bao danh|sbd|cu phap|ma nhom|nhap thong tin/.test(q)) {
      return {
        text: 'Cú pháp **Số báo danh** của **' + LEVEL + '**:\n' +
          '• **' + LV_CODE + ' - Mã nhóm đại sứ - Họ và tên**\n' +
          '• Ví dụ: `' + LV_CODE + ' - DS01 - NGUYỄN VĂN AN`\n' +
          '• Lưu ý: các phần cách nhau bằng dấu gạch ngang có khoảng trắng hai bên (` - `), họ tên gõ **tiếng Việt có dấu đầy đủ** đúng như BTC đã gửi đầu buổi học.',
        zalo: false
      };
    }

    if (/e08|khong tim thay ho so|lech sdt|sai so dien thoai|doi so|086|khop ca so dien thoai/.test(q)) {
      return {
        text: '**Xử lý lỗi ' + LV_CODE.replace('LV', 'L') + '-E08 (Không tìm thấy hồ sơ khớp SĐT & Email):**\n' +
          '1. Kiểm tra lại xem lúc thi trước đó Quý học viên có gõ nhầm 1–2 chữ số điện thoại hoặc dùng Gmail khác không.\n' +
          '2. Nếu vẫn báo lỗi, bấm nút **"Báo lỗi cho BTC"** trên thông báo lỗi để lưu ảnh rồi gửi qua **Zalo OA của Viện** — hệ thống **tự động kiểm tra và đồng bộ lại SĐT/Email** cho Quý học viên ngay trong vài giây ạ!',
        zalo: true
      };
    }

    if (/e03|danh sach thanh vien|chua co trong danh sach|chua dang ky/.test(q)) {
      return {
        text: '**Xử lý lỗi ' + LV_CODE.replace('LV', 'L') + '-E03 (Chưa có trong danh sách thành viên):**\n' +
          '• Kiểm tra lại đúng **Số điện thoại 10 số** (bắt đầu bằng số `0`, không dấu cách) và **Gmail** đã đăng ký thành viên Viện.\n' +
          '• Nếu chắc chắn đã đăng ký thành viên nhưng vẫn báo E03, Quý học viên gửi ảnh lỗi qua **Zalo OA của Viện** để hệ thống đối chiếu và mở khóa ngay ạ.',
        zalo: true
      };
    }

    if (/e01|e10|mat mang|khong ket noi|quay mai|cham|server|may chu|timeout|treo/.test(q)) {
      return {
        text: '**Xử lý lỗi kết nối (E01 / E10):**\n' +
          '• **Yên tâm:** Thông tin đã nhập và bài đã làm **vẫn được giữ nguyên** trên trang.\n' +
          '• Kiểm tra lại Wi-Fi / 4G, đợi khoảng **30–60 giây** rồi bấm lại nút vừa thao tác.\n' +
          '• Nếu dùng trình duyệt mở trong Zalo/Facebook bị chậm, nên mở link trang thi bằng **Chrome** hoặc **Safari**.',
        zalo: false
      };
    }

    if (/e02|dong bai|het han|mo thi|chua mo/.test(q)) {
      return {
        text: '**Lỗi E02 (Bài thi hoặc hạn nộp đã đóng):**\n' +
          'Đợt thi/hạn nộp hiện đã đóng theo lịch của BTC. Quý học viên vui lòng nhắn **Zalo OA của Viện** kèm họ tên và số báo danh để BTC hỗ trợ kiểm tra lịch thi ạ.',
        zalo: true
      };
    }

    if (/video|nop video|2 link|link video|youtube|drive/.test(q)) {
      return {
        text: '**Hướng dẫn nộp 2 link video (Level 4):**\n' +
          '• Chuẩn bị sẵn 2 đường link video (YouTube chế độ Công khai/Không công khai hoặc Google Drive đã mở quyền **Bất kỳ ai có đường liên kết đều xem được**).\n' +
          '• Nhập đúng **SĐT** và **Gmail** đã dùng khi thi đạt Level 4.\n' +
          '• Nếu hệ thống báo `L4-E08` do lệch SĐT, gửi ảnh báo lỗi vào **Zalo OA của Viện** để hệ thống tự sửa tự động ngay ạ.',
        zalo: true
      };
    }

    if (/chung nhan|giay chung nhan|tra cuu|bang|ket qua|gui mail|email/.test(q)) {
      return {
        text: '**Nhận & tra cứu Giấy chứng nhận:**\n' +
          '• Kết quả và giấy chứng nhận bản mềm được gửi về đúng **Gmail** Quý học viên đã nhập (nhớ kiểm tra cả mục **Thư rác / Spam**).\n' +
          '• Để tra cứu tự động 24/7, Quý học viên nhắn **Số điện thoại đã đăng ký thi** vào **Zalo OA của Viện**, trợ lý sẽ xác minh Gmail và gửi thông tin chứng nhận ngay ạ.',
        zalo: true
      };
    }

    if (/dia chi|van phong|tru so|ha noi|thu duc|hcm/.test(q)) {
      return {
        text: '**Địa điểm Viện Nghiên Cứu Y Học Sự Sống (LIMES):**\n' +
          '• **Trụ sở chính:** 25 đường 37, KĐT Vạn Phúc, P. Hiệp Bình Phước, TP. Thủ Đức, TP. HCM.\n' +
          '• **Văn phòng Hà Nội:** 146 A4, KĐT Đại Kim, Q. Hoàng Mai, Hà Nội.',
        zalo: false
      };
    }

    if (/hotline|so dien thoai vien|lien he|goi dien|tu van|btc|ban to chuc|ho tro|zalo|nhan vien|nguoi that|e99/.test(q)) {
      return {
        text: 'BTC luôn sẵn sàng hỗ trợ Quý học viên trực tiếp qua:\n' +
          '• **Hotline:** `0972 972 817` (bấm nút gọi màu đỏ cam bên ngoài hoặc gọi trực tiếp)\n' +
          '• **Zalo OA của Viện:** bấm nút bên dưới để nhắn ngay (nếu đang gặp lỗi kỹ thuật, hãy gửi kèm **ảnh báo lỗi** để hệ thống tự động chẩn đoán và sửa ngay ạ).',
        zalo: true
      };
    }

    // Tìm kiếm tri thức trên Supabase + 146 video YouTube của Viện
    var kb = searchKb(raw);
    if (kb.videos.length || kb.docs.length || kb.faq) {
      var parts = [];
      if (kb.faq && kb.topFaqSc >= kb.topVideoSc && kb.topFaqSc >= kb.topDocSc) {
        parts.push('**' + kb.faq.q + '**\n' + kb.faq.a);
      } else if (kb.docs.length && kb.topDocSc > kb.topVideoSc) {
        parts.push('**Kiến thức từ thư viện Viện LIMES:**\n' + kb.docs[0].s + (kb.docs[0].u ? '\nXem chi tiết: ' + kb.docs[0].u : ''));
      } else if (kb.videos.length && kb.videos[0].s) {
        parts.push('**Thông tin tóm tắt từ bài giảng của Viện:**\n' + kb.videos[0].s);
      }
      if (kb.videos.length) {
        parts.push('**Video bài giảng YouTube liên quan:**');
      }
      parts.push('_Thông tin mang tính giáo dục, không thay thế chẩn đoán và điều trị của bác sĩ._');
      return {
        text: parts.join('\n\n'),
        videos: kb.videos,
        zalo: false
      };
    }

    return {
      text: 'Cảm ơn Quý học viên đã nhắn cho **Trợ lý Hệ thống thi LIMES (' + LEVEL + ')**.\n' +
        'Quý học viên có thể hỏi về cú pháp SBD, xử lý mã lỗi (E08, E03, E01, E10), nộp video, hoặc hỏi chủ đề bài giảng sức khỏe (vd: *uống nước*, *gan tim tỳ phổi thận*, *5 yếu tố gây bệnh*…) để Trợ lý gửi video YouTube phù hợp, hoặc bấm **Nhắn Zalo OA của Viện** để được hỗ trợ trực tiếp ạ.',
      zalo: true
    };
  }

  /* --------------------------- Premium Styles --------------------------- */
  var css = '' +
    '@keyframes lcbCallPulse{0%{box-shadow:0 0 0 0 rgba(242,68,35,.38),0 0 0 7px rgba(242,68,35,.16)}70%{box-shadow:0 0 0 12px rgba(242,68,35,0),0 0 0 16px rgba(242,68,35,0)}100%{box-shadow:0 0 0 0 rgba(242,68,35,0),0 0 0 7px rgba(242,68,35,.16)}}' +
    '@keyframes lcbFloat{0%,100%{transform:translateY(0)}50%{transform:translateY(-3px)}}' +
    '#limes-cb-dock{position:fixed;right:20px;bottom:20px;z-index:9998;display:flex;flex-direction:column;align-items:flex-end;gap:14px;font-family:"Asap",Arial,sans-serif}' +
    '#limes-cb-dock[hidden]{display:none !important}' +
    '#limes-cb-dock.lcb-inline{position:static;flex-direction:row;align-items:center;justify-content:center;flex-wrap:wrap;gap:12px;' +
      'margin:16px auto 4px;padding:10px 16px;max-width:560px;background:#fff;border:1px solid #d9ecf7;border-radius:18px;box-shadow:0 6px 18px rgba(11,49,90,.07)}' +
    '#limes-cb-dock.lcb-inline .lcb-fab-zalo,#limes-cb-dock.lcb-inline .lcb-fab-call{width:44px;height:44px}' +
    '#limes-cb-dock.lcb-inline .lcb-fab-zalo img{width:42px;height:42px}' +
    '#limes-cb-dock.lcb-inline .lcb-chat-circle{width:44px;height:44px}' +
    '#limes-cb-dock.lcb-inline .lcb-chat-pill{padding:9px 14px;font-size:13px;animation:none}' +
    '#limes-cb-dock.lcb-inline .lcb-fab-call{box-shadow:0 4px 12px rgba(242,68,35,.28);animation:none}' +
    '.lcb-fab-zalo{width:54px;height:54px;border-radius:50%;background:transparent;display:grid;place-items:center;' +
      'text-decoration:none;transition:transform .18s ease;touch-action:manipulation;-webkit-tap-highlight-color:transparent;cursor:pointer}' +
    '.lcb-fab-zalo:hover{transform:scale(1.09)}' +
    '.lcb-fab-zalo img{width:52px;height:52px;object-fit:contain;display:block;pointer-events:none;filter:drop-shadow(0 6px 14px rgba(0,104,255,.28))}' +
    '.lcb-fab-call{width:54px;height:54px;border-radius:50%;background:linear-gradient(145deg,#ff6a45 0%,#f24423 100%);color:#fff;' +
      'display:grid;place-items:center;text-decoration:none;box-shadow:0 0 0 7px rgba(242,68,35,.18),0 8px 20px rgba(242,68,35,.32);' +
      'animation:lcbCallPulse 2.2s infinite;transition:transform .18s ease;touch-action:manipulation;-webkit-tap-highlight-color:transparent}' +
    '.lcb-fab-call:hover{transform:scale(1.08)}' +
    '.lcb-chat-row{display:flex;align-items:center;gap:10px;background:transparent;border:0;padding:0;cursor:pointer;outline:none}' +
    '.lcb-chat-pill{position:relative;background:linear-gradient(90deg,#2541f5 0%,#6352f8 100%);color:#fff;' +
      'font:800 13.5px/1 "Asap",Arial,sans-serif;letter-spacing:.04em;padding:12px 18px;border-radius:12px;' +
      'box-shadow:0 8px 22px rgba(56,67,246,.34);transition:transform .18s ease,box-shadow .18s ease;animation:lcbFloat 3s ease-in-out infinite}' +
    '.lcb-chat-pill::after{content:"";position:absolute;right:-7px;top:50%;transform:translateY(-50%);' +
      'border-top:7px solid transparent;border-bottom:7px solid transparent;border-left:8px solid #6352f8}' +
    '.lcb-chat-row:hover .lcb-chat-pill{transform:translateX(-2px);box-shadow:0 12px 26px rgba(56,67,246,.44)}' +
    '.lcb-chat-circle{position:relative;width:56px;height:56px;border-radius:50%;' +
      'background:linear-gradient(145deg,#38b6ff 0%,#1C00CC 100%);padding:3px;' +
      'box-shadow:0 10px 26px rgba(28,0,204,.32);display:grid;place-items:center;transition:transform .18s ease}' +
    '.lcb-chat-row:hover .lcb-chat-circle{transform:scale(1.07)}' +
    '.lcb-chat-circle img{width:100%;height:100%;border-radius:50%;background:#fff;padding:3px;object-fit:contain;display:block}' +
    '.lcb-chat-circle .cb-dot{position:absolute;right:1px;bottom:1px;width:12px;height:12px;border-radius:50%;background:#22c55e;border:2.5px solid #fff}' +

    '#limes-cb-backdrop{position:fixed;inset:0;z-index:9998;background:rgba(10,32,64,.45);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);animation:lcbFade .2s ease}' +
    '#limes-cb-backdrop[hidden]{display:none !important}' +
    '@keyframes lcbFade{from{opacity:0}to{opacity:1}}' +
    '@keyframes lcbIn{from{opacity:0;transform:translate(-50%,-48%) scale(.96)}to{opacity:1;transform:translate(-50%,-50%) scale(1)}}' +
    '@keyframes lcbMsgIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}' +
    '@keyframes lcbBlink{0%,80%,100%{opacity:.25;transform:scale(.85)}40%{opacity:1;transform:scale(1)}}' +

    '#limes-cb-panel{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:9999;' +
      'width:min(860px,calc(100vw - 48px));height:min(760px,calc(100vh - 48px));' +
      'background:#fff;border-radius:24px;border:1px solid rgba(11,49,90,.14);' +
      'box-shadow:0 32px 84px rgba(8,32,68,.38),0 6px 20px rgba(11,49,90,.12);display:flex;flex-direction:column;overflow:hidden;' +
      'font-family:"Asap",Arial,sans-serif;animation:lcbIn .22s cubic-bezier(.22,1,.36,1)}' +
    '#limes-cb-panel[hidden]{display:none !important}' +

    '.lcb-head{background:linear-gradient(135deg,#0a2a52 0%,#0f3f74 60%,#154c8a 100%);color:#fff;padding:18px 24px;' +
      'display:flex;align-items:center;gap:14px;border-bottom:3px solid #D7AE4D;flex-shrink:0}' +
    '.lcb-head-logo{position:relative;flex-shrink:0}' +
    '.lcb-head-logo img{width:48px;height:48px;border-radius:50%;background:#fff;padding:3px;display:block;box-shadow:0 3px 12px rgba(0,0,0,.24)}' +
    '.lcb-head-logo i{position:absolute;right:0;bottom:0;width:13px;height:13px;border-radius:50%;background:#22c55e;border:2.5px solid #0d3666}' +
    '.lcb-title{flex:1;min-width:0}' +
    '.lcb-title b{display:block;font-size:19px;font-weight:800;line-height:1.25;letter-spacing:.01em}' +
    '.lcb-title small{display:flex;align-items:center;gap:8px;font-size:13.5px;color:#dbeafe;margin-top:4px;font-weight:500}' +
    '.lcb-badge{background:rgba(215,174,77,.22);color:#ffd76a;border:1px solid rgba(215,174,77,.5);border-radius:999px;padding:2px 10px;font-size:12.5px;font-weight:700}' +
    '.lcb-close{background:rgba(255,255,255,.14);color:#fff;border:1px solid rgba(255,255,255,.22);width:40px;height:40px;border-radius:50%;' +
      'cursor:pointer;display:grid;place-items:center;transition:background .15s ease,transform .15s ease;flex-shrink:0}' +
    '.lcb-close:hover{background:rgba(255,255,255,.26);transform:rotate(90deg)}' +

    '.lcb-body{flex:1;overflow-y:auto;padding:22px 26px 16px;background:linear-gradient(180deg,#f6faff 0%,#eef5fb 100%);' +
      'display:flex;flex-direction:column;gap:16px;scrollbar-width:thin;scrollbar-color:#bdd5ea transparent}' +
    '.lcb-body::-webkit-scrollbar{width:6px}' +
    '.lcb-body::-webkit-scrollbar-track{background:transparent}' +
    '.lcb-body::-webkit-scrollbar-thumb{background:#bdd5ea;border-radius:999px}' +
    '.lcb-body::-webkit-scrollbar-thumb:hover{background:#94badc}' +

    '.lcb-row{display:flex;align-items:flex-end;gap:10px;animation:lcbMsgIn .18s ease}' +
    '.lcb-row.user{justify-content:flex-end}' +
    '.lcb-av{width:34px;height:34px;border-radius:50%;background:#fff;padding:2.5px;border:1px solid #d5e6f5;flex-shrink:0;box-shadow:0 2px 6px rgba(11,49,90,.08)}' +
    '.lcb-col{display:flex;flex-direction:column;max-width:78%;min-width:0}' +
    '.lcb-row.user .lcb-col{align-items:flex-end}' +
    '.lcb-msg{padding:14px 18px;border-radius:18px;font-size:16.5px;line-height:1.65;word-wrap:break-word}' +
    '.lcb-row.bot .lcb-msg{background:#fff;color:#173454;border:1px solid #dcebf7;border-bottom-left-radius:6px;box-shadow:0 3px 10px rgba(11,49,90,.06)}' +
    '.lcb-row.user .lcb-msg{background:linear-gradient(135deg,#1C00CC 0%,#0875bc 100%);color:#fff;border-bottom-right-radius:6px;box-shadow:0 4px 14px rgba(28,0,204,.22)}' +
    '.lcb-msg code{background:#eef6fd;color:#0b315a;padding:2px 7px;border-radius:6px;font-size:14.5px;font-family:Consolas,monospace}' +
    '.lcb-msg a{color:#0875bc;font-weight:700;text-decoration:underline}' +
    '.lcb-row.user .lcb-msg a{color:#ffd76a}' +
    '.lcb-time{font-size:12px;color:#7b93ab;margin-top:4px;padding:0 4px}' +
    '.lcb-zalo-cta{display:inline-flex;align-items:center;gap:8px;margin-top:12px;background:linear-gradient(135deg,#0068ff 0%,#0052cc 100%);' +
      'color:#fff !important;text-decoration:none !important;padding:10px 18px;border-radius:999px;font-size:15px;font-weight:700;' +
      'box-shadow:0 5px 14px rgba(0,104,255,.26);transition:transform .15s ease}' +
    '.lcb-zalo-cta:hover{transform:translateY(-1px)}' +
    '.lcb-yt-list{display:flex;flex-direction:column;gap:8px;margin-top:10px}' +
    '.lcb-yt-card{display:flex;align-items:center;gap:10px;padding:8px;border-radius:12px;background:#f4f9fe;border:1px solid #d2e7f8;' +
      'text-decoration:none !important;color:#0b315a !important;transition:background .15s,transform .15s}' +
    '.lcb-yt-card:hover{background:#e6f3fd;transform:translateY(-1px)}' +
    '.lcb-yt-thumb{position:relative;width:96px;height:54px;border-radius:8px;overflow:hidden;flex-shrink:0;background:#0b315a}' +
    '.lcb-yt-thumb img{width:100%;height:100%;object-fit:cover;display:block}' +
    '.lcb-yt-play{position:absolute;inset:0;display:grid;place-items:center;background:rgba(0,0,0,.22)}' +
    '.lcb-yt-play span{width:28px;height:20px;border-radius:6px;background:#ff0000;color:#fff;font-size:11px;display:grid;place-items:center;padding-left:2px}' +
    '.lcb-yt-info{flex:1;min-width:0}' +
    '.lcb-yt-title{font-size:13.5px;font-weight:700;line-height:1.35;color:#0b315a;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}' +
    '.lcb-yt-sub{font-size:11.5px;color:#0875bc;font-weight:600;margin-top:3px}' +

    '.lcb-typing{display:inline-flex;align-items:center;gap:5px;padding:6px 2px}' +
    '.lcb-typing span{width:8px;height:8px;border-radius:50%;background:#0875bc;animation:lcbBlink 1.1s infinite ease-in-out}' +
    '.lcb-typing span:nth-child(2){animation-delay:.18s}' +
    '.lcb-typing span:nth-child(3){animation-delay:.36s}' +

    '.lcb-form{display:flex;align-items:center;gap:10px;padding:14px 22px 16px;background:#fff;border-top:1px solid #e4f0fa;flex-shrink:0}' +
    '.lcb-form input{flex:1;min-width:0;background:#f4f8fc;border:1.5px solid #d5e6f5;border-radius:999px;padding:12px 18px;' +
      'font:500 16px "Asap",Arial,sans-serif;color:#173454;outline:none;transition:border-color .15s,background .15s}' +
    '.lcb-form input:focus{background:#fff;border-color:#0875bc;box-shadow:0 0 0 3px rgba(8,117,188,.14)}' +
    '.lcb-send{background:linear-gradient(135deg,#1C00CC 0%,#0875bc 100%);color:#fff;border:0;width:46px;height:46px;border-radius:50%;' +
      'cursor:pointer;display:grid;place-items:center;flex-shrink:0;box-shadow:0 5px 14px rgba(28,0,204,.26);transition:transform .15s ease}' +
    '.lcb-send:hover{transform:scale(1.06)}' +
    '.lcb-send:active{transform:scale(.96)}' +

    '@media (max-width:768px){' +
      'body{padding-bottom:84px}' +
      '#limes-cb-dock:not(.lcb-inline){right:10px;bottom:12px;gap:10px}' +
      '#limes-cb-dock:not(.lcb-inline) .lcb-fab-zalo,#limes-cb-dock:not(.lcb-inline) .lcb-fab-call{width:44px;height:44px}' +
      '#limes-cb-dock:not(.lcb-inline) .lcb-fab-zalo img{width:42px;height:42px}' +
      '#limes-cb-dock:not(.lcb-inline) .lcb-chat-circle{width:46px;height:46px}' +
      '#limes-cb-dock:not(.lcb-inline) .lcb-chat-pill{display:none}' +
      '@keyframes lcbIn{from{opacity:0;transform:translateY(16px)}to{opacity:1;transform:translateY(0)}}' +
      '#limes-cb-panel{left:0;top:0;right:0;bottom:0;transform:none;width:100vw;height:100vh;height:100dvh;max-width:100vw;max-height:100dvh;border-radius:0;border:0;box-shadow:none}' +
      '.lcb-head{padding:calc(12px + env(safe-area-inset-top,0px)) 16px 12px}' +
      '.lcb-head-logo img{width:42px;height:42px}.lcb-title b{font-size:16.5px}.lcb-title small{font-size:12.5px}' +
      '.lcb-body{padding:14px 14px 10px;gap:12px}.lcb-col{max-width:86%}.lcb-av{width:28px;height:28px}' +
      '.lcb-msg{padding:11px 14px;font-size:15.5px;line-height:1.58}' +
      '.lcb-form{padding:10px 14px calc(12px + env(safe-area-inset-bottom,0px))}' +
      '.lcb-form input{padding:11px 16px;font-size:16px}.lcb-send{width:44px;height:44px}}';

  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  /* --------------------------- DOM --------------------------- */
  var dock = document.createElement('div');
  dock.id = 'limes-cb-dock';
  dock.innerHTML =
    '<a class="lcb-fab-zalo" href="' + ZALO_URL + '" target="' + ZALO_TARGET + '" rel="noopener noreferrer" aria-label="Nhắn Zalo OA Viện LIMES" title="Nhắn Zalo OA của Viện">' +
      '<img src="' + ZALO_ICON_URL + '" alt="Zalo">' +
    '</a>' +
    '<a class="lcb-fab-call" href="tel:' + HOTLINE_TEL + '" target="_top" aria-label="Gọi Hotline ' + HOTLINE_DISPLAY + '" title="Hotline: ' + HOTLINE_DISPLAY + '">' +
      '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/>' +
        '<path d="M14.05 2a9 9 0 0 1 8 7.94"/><path d="M14.05 6A5 5 0 0 1 18 10"/>' +
      '</svg>' +
    '</a>' +
    '<button type="button" class="lcb-chat-row" id="limes-cb-btn" aria-label="Mở Trợ lý hỗ trợ thi LIMES">' +
      '<span class="lcb-chat-pill">CHAT NGAY</span>' +
      '<span class="lcb-chat-circle"><img src="' + LOGO_URL + '" alt="LIMES"><i class="cb-dot" aria-hidden="true"></i></span>' +
    '</button>';

  var btn = dock.querySelector('#limes-cb-btn');

  var backdrop = document.createElement('div');
  backdrop.id = 'limes-cb-backdrop';
  backdrop.hidden = true;

  var panel = document.createElement('section');
  panel.id = 'limes-cb-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Trợ lý Hệ thống thi LIMES');
  panel.hidden = true;

  panel.innerHTML =
    '<div class="lcb-head">' +
      '<div class="lcb-head-logo"><img src="' + LOGO_URL + '" alt="Logo LIMES"><i aria-hidden="true"></i></div>' +
      '<div class="lcb-title">' +
        '<b>Trợ lý Hệ thống thi LIMES</b>' +
        '<small><span>Trực tuyến 24/7</span><span class="lcb-badge">' + escHtml(LEVEL) + '</span></small>' +
      '</div>' +
      '<button type="button" class="lcb-close" id="lcbClose" aria-label="Thu gọn hộp thoại" title="Đóng">' +
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>' +
      '</button>' +
    '</div>' +
    '<div class="lcb-body" id="lcbBody" aria-live="polite"></div>' +
    '<form class="lcb-form" id="lcbForm">' +
      '<input type="text" id="lcbInput" placeholder="Nhập câu hỏi cần hỗ trợ..." autocomplete="off">' +
      '<button type="submit" class="lcb-send" aria-label="Gửi tin nhắn" title="Gửi">' +
        '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>' +
      '</button>' +
    '</form>';

  if (IN_FRAME) {
    dock.className = 'lcb-inline';
    var shell = document.querySelector('.shell') || document.body;
    shell.appendChild(dock);
  } else {
    document.body.appendChild(dock);
  }
  document.body.appendChild(backdrop);
  document.body.appendChild(panel);

  var bodyEl = panel.querySelector('#lcbBody');
  var formEl = panel.querySelector('#lcbForm');
  var inputEl = panel.querySelector('#lcbInput');
  var closeEl = panel.querySelector('#lcbClose');

  function addMessage(sender, text, showZalo, videos) {
    var row = document.createElement('div');
    row.className = 'lcb-row ' + sender;
    var ytHtml = '';
    if (videos && videos.length) {
      ytHtml = '<div class="lcb-yt-list">' + videos.map(function (v) {
        return '<a class="lcb-yt-card" href="' + escHtml(v.u) + '" target="_blank" rel="noopener">' +
          '<div class="lcb-yt-thumb"><img src="https://i.ytimg.com/vi/' + escHtml(v.id) + '/mqdefault.jpg" alt="" loading="lazy">' +
            '<div class="lcb-yt-play"><span>▶</span></div></div>' +
          '<div class="lcb-yt-info"><div class="lcb-yt-title">' + escHtml(v.t) + '</div><div class="lcb-yt-sub">Xem bài giảng trên YouTube ↗</div></div>' +
        '</a>';
      }).join('') + '</div>';
    }
    var zaloHtml = showZalo
      ? '<br><a class="lcb-zalo-cta" href="' + ZALO_URL + '" target="' + ZALO_TARGET + '" rel="noopener noreferrer">💬 Nhắn Zalo OA của Viện</a>'
      : '';
    var avatarHtml = sender === 'bot' ? '<img class="lcb-av" src="' + LOGO_URL + '" alt="">' : '';
    row.innerHTML =
      avatarHtml +
      '<div class="lcb-col">' +
        '<div class="lcb-msg">' + formatMsg(text) + ytHtml + zaloHtml + '</div>' +
        '<span class="lcb-time">' + nowTime() + '</span>' +
      '</div>';
    bodyEl.appendChild(row);
    bodyEl.scrollTop = bodyEl.scrollHeight;
  }

  function showTyping() {
    var row = document.createElement('div');
    row.className = 'lcb-row bot';
    row.innerHTML =
      '<img class="lcb-av" src="' + LOGO_URL + '" alt="">' +
      '<div class="lcb-col"><div class="lcb-msg"><div class="lcb-typing"><span></span><span></span><span></span></div></div></div>';
    bodyEl.appendChild(row);
    bodyEl.scrollTop = bodyEl.scrollHeight;
    return row;
  }

  addMessage(
    'bot',
    'Xin chào Quý học viên đang làm bài **' + LEVEL + '**!\nTrợ lý LIMES sẵn sàng hỗ trợ nhanh cú pháp SBD, xử lý mã lỗi (E01, E03, E08, E10), nộp video hoặc kết nối trực tiếp Zalo OA của Viện.',
    false
  );

  function looksLikeErrorReport(raw) {
    var n = norm(raw);
    var hasCode = /ma loi\s*:\s*l[1-6]-e\d{2}|\bl[1-6]-e\d{2}\b/.test(n);
    var hasContact = /(?:\+?84|0)(?:[\s.\-]?\d){9}(?!\d)/.test(raw) || /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/.test(raw);
    return /bao loi he thong thi/.test(n) || hasCode ||
      (hasContact && /khong tim thay ho so|lech sdt|lech so dien thoai|sai so dien thoai|chua co trong danh sach thanh vien|khong nop duoc video/.test(n));
  }

  function ask(text) {
    var clean = String(text || '').trim();
    if (!clean) return;
    addMessage('user', clean, false);
    var typingRow = showTyping();

    // Nếu học viên gửi tin nhắn báo lỗi (kèm mã lỗi / SĐT / Email) -> gọi Cloud Run tự động kiểm tra & sửa lỗi ngay!
    if (looksLikeErrorReport(clean)) {
      fetch(AUTOHEAL_WEB_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: clean, level: LEVEL })
      })
        .then(function (r) { return r.json(); })
        .then(function (data) {
          if (typingRow && typingRow.parentNode) typingRow.parentNode.removeChild(typingRow);
          if (data && data.isError && data.replyToLearner) {
            var prefix = data.healed ? '✅ **ĐÃ TỰ ĐỘNG SỬA LỖI THÀNH CÔNG**\n' : 'ℹ️ **KẾT QUẢ KIỂM TRA TỰ ĐỘNG**\n';
            addMessage('bot', prefix + data.replyToLearner, !data.healed);
            return;
          }
          var fallback = getReply(clean);
          addMessage('bot', fallback.text, fallback.zalo, fallback.videos);
        })
        .catch(function () {
          if (typingRow && typingRow.parentNode) typingRow.parentNode.removeChild(typingRow);
          var fallback = getReply(clean);
          addMessage('bot', fallback.text, fallback.zalo, fallback.videos);
        });
      return;
    }

    loadKb().then(function () {
      var res = getReply(clean);
      setTimeout(function () {
        if (typingRow && typingRow.parentNode) typingRow.parentNode.removeChild(typingRow);
        addMessage('bot', res.text, res.zalo, res.videos);
      }, 240);
    });
  }

  var prevOverflow = '';
  function openChat() {
    backdrop.hidden = false;
    panel.hidden = false;
    dock.hidden = true;
    prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    setTimeout(function () { inputEl.focus(); }, 60);
  }

  function closeChat() {
    backdrop.hidden = true;
    panel.hidden = true;
    dock.hidden = false;
    document.body.style.overflow = prevOverflow;
  }

  formEl.addEventListener('submit', function (e) {
    e.preventDefault();
    var v = inputEl.value;
    inputEl.value = '';
    ask(v);
  });

  btn.addEventListener('click', openChat);
  closeEl.addEventListener('click', closeChat);
  backdrop.addEventListener('click', closeChat);
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !panel.hidden) closeChat();
  });
})();
