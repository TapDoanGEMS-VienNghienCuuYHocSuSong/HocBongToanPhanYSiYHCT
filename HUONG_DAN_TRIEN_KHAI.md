# Hướng Dẫn Triển Khai Hệ Thống Web App Cấp Thư Chúc Mừng Học Bổng Y Sĩ YHCT (GEMS & LIMES)

## 1. Cấu trúc đồng bộ 3 lớp (Zero-Code)
- **Dữ liệu gốc Đại sứ (`Master_Du_Lieu_Goc_Dai_Su_GEMS`)**: ID `1rfIixzXblB0ymQTxMtnUUJtQZg2dA5DES_rSsods8pM` (Mã gốc `01TSGEMS`, `0102DS`..`0331DS`).
- **Dữ liệu hệ thống cũ K04 (`00 - QUẢN LÝ TỔNG HỢP LINK K04`)**: ID `1LeR9zoREwg-TIkEXLgEETJxLwVZlI4UIKP6mAFnWieQ` và **Danh sách chính thức K04**: ID `1Mkk7LrWPijT4GLb-vA7Fd-zLh3RlBzS_iR2YGA74rFk`.
- **Thư mục lưu Thư Chúc Mừng đã cấp**: Tự động tạo thư mục con `02_Thu_Chuc_Mung_Da_Cap/K04` bên trong thư mục `Y SĨ YHCT` (`12bQRUo1ko_iWQ5_TEk45h-P8s61XEY7G`).

## 2. Triển khai Apps Script (3 phút)
1. Mở file `00 - QUẢN LÝ TỔNG HỢP LINK K04` trên Google Sheets -> **Tiện ích mở rộng (Extensions) > Apps Script**.
2. Dán toàn bộ nội dung file `Code_HocBong_YSYHCT.gs` vào và bấm **Lưu**.
3. (Tùy chọn) Vào **Cài đặt dự án > Thuộc tính tập lệnh**, thêm `GEMS_HB_ADMIN_PIN` để đặt mã PIN quản trị riêng.
4. Bấm **Triển khai (Deploy) > Tùy chọn triển khai mới > Ứng dụng web**:
   - Thực thi với tư cách: **Tôi (Me)**
   - Ai có quyền truy cập: **Bất kỳ ai (Anyone)**
5. Copy đường dẫn Web App (`https://script.google.com/macros/s/.../exec`) dán vào `apiUrl` trong file `config.js`.

## 3. Đẩy lên GitHub Pages (2 phút)
1. Giải nén file `.zip` và đẩy toàn bộ thư mục lên kho GitHub Pages.
2. Thêm GitHub Secret tên `GEMS_SCHOLARSHIP_API_URL` với giá trị là URL Web App ở bước 2 để GitHub Actions tự đồng bộ `data/public_snapshot.json` mỗi 15 phút.
3. Mọi đường dẫn mời dạng `https://<ten-mien>/<app>/03GEMS/0311DS/ref=K04` sẽ được `404.html` tự động điều hướng chuẩn xác và ghi nhận nhân duyên giới thiệu.


## Kích hoạt quy trình tự động tạo ảnh Avatar mặc đồng phục GEMS (AI)
Khi học viên tải ảnh chân dung thật lên Web App, hệ thống sẽ **luôn tạo lại ảnh avatar mặc đồng phục áo polo GEMS trước**, lưu vào thư mục Drive `02_Avatar_Mac_Dong_Phuc_GEMS` đúng theo họ tên (`HỌ VÀ TÊN - Avatar Đồng Phục GEMS.png`), rồi mới tự động chèn ảnh avatar mới tạo đó vào Thư Chúc Mừng.

Để kích hoạt chế độ tạo ảnh AI tự động trên máy chủ Apps Script:
1. Mở dự án Apps Script (`Code_HocBong_YSYHCT.gs`) → chọn **Cài đặt dự án (Project Settings)** → mục **Thuộc tính tập lệnh (Script Properties)**.
2. Thêm thuộc tính mới:
   - Tên thuộc tính: `GEMINI_API_KEY`
   - Giá trị: Khóa Gemini API của đơn vị (lấy tại Google AI Studio).
   - *(Tùy chọn)* `GEMS_HB_ADMIN_PIN`: Mã PIN quản trị cho trang `/admin.html` (mặc định `202688`).
3. Lưu lại và **Triển khai lại bản mới (New deployment)** cho Web App.
