/**
 * Cấu hình kết nối duy nhất (Zero-Code) cho Cổng Đăng ký & Quản trị Học bổng K04
 * Sau khi triển khai Web App trong Google Apps Script, chỉ cần dán URL vào APPS_SCRIPT_URL bên dưới.
 */
window.GEMS_K04_CONFIG = {
  CLOUD_RUN_API_URL: 'https://gems-hocbong-api-112829855860.asia-southeast1.run.app/', // Dán URL Google Cloud Run (gems-hocbong-api) sau khi chạy deploy_cloudrun.sh
  APPS_SCRIPT_URL: 'https://script.google.com/macros/s/AKfycbwFMcD75pnAbwGRfLXM1nc8D2Lfe3HQFdIzlBXwUNexBlj-hBEiCz5Eq6EOWmh_dFhFiQ/exec', // Dán URL Web App Apps Script dạng https://script.google.com/macros/s/.../exec
  PROGRAM_TITLE: 'Học Bổng Y Sĩ YHCT K04 – GEMS & LIMES',
  CANVA_TEMPLATE_URL: 'https://www.canva.com/design/DAHdSz0NX68/Fn9Ia9v8rtx0m8-1VzUz-w/edit',
  ORIGINAL_FORM_URL: 'https://docs.google.com/forms/d/e/1FAIpQLSdKrJfEWrEfaOQ6KORi7JxcIETzS_P8Lr0iaqES5_lbZic6-w/viewform'
};
