#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Lệnh triển khai Google Cloud Run cho Hệ Thống Học Bổng Y Sĩ YHCT GEMS (v4.0)
# Chạy trên Google Cloud Shell sau khi giải nén thư mục cloudrun_gems_hocbong_v4.0
# ==============================================================================

SERVICE_NAME="gems-hocbong-api"
REGION="asia-southeast1"
MASTER_SHEET_ID="1nomtddEor_Y2fIrXnWEXfSP8hAa1_eREmhOu3h-DO2A"
MASTER_DAI_SU_SHEET_ID="1rfIixzXblB0ymQTxMtnUUJtQZg2dA5DES_rSsods8pM"
SLIDE_TEMPLATE_ID="1RbaPUelm5s98f1WQq7E22OwkqWQuU9rfD_KrbZbpyPs"

if [ -z "${GEMINI_API_KEY:-}" ]; then
  echo "Vui lòng nhập biến môi trường GEMINI_API_KEY trước khi chạy:"
  echo "  export GEMINI_API_KEY='AIza...'"
  echo "  bash deploy_cloudrun.sh"
  exit 1
fi

AUTH_SECRET="${AUTH_SECRET:-GEMS_HOCBONG_SECRET_2026}"

gcloud run deploy "$SERVICE_NAME" \
  --source . \
  --region "$REGION" \
  --allow-unauthenticated \
  --memory 1Gi \
  --cpu 1 \
  --timeout 120 \
  --max-instances 30 \
  --set-env-vars "GEMINI_API_KEY=${GEMINI_API_KEY},MASTER_SHEET_ID=${MASTER_SHEET_ID},MASTER_DAI_SU_SHEET_ID=${MASTER_DAI_SU_SHEET_ID},SLIDE_TEMPLATE_ID=${SLIDE_TEMPLATE_ID},AUTH_SECRET=${AUTH_SECRET},GEMINI_IMAGE_MODEL=gemini-2.5-flash-image,GEMINI_TEXT_MODEL=gemini-3.5-flash-lite"

echo ""
echo "Triển khai hoàn tất! Hãy nhớ cấp quyền Người chỉnh sửa (Editor) cho email Service Account của Cloud Run trên:"
echo "  1. Master Sheet: https://docs.google.com/spreadsheets/d/${MASTER_SHEET_ID}/edit"
echo "  2. Master Đại Sứ: https://docs.google.com/spreadsheets/d/${MASTER_DAI_SU_SHEET_ID}/edit"
echo "  3. Google Slides Thư Chúc Mừng: https://docs.google.com/presentation/d/${SLIDE_TEMPLATE_ID}/edit"
