# Hệ Thống Đăng Ký & Quản Trị Đa Khóa — Học Bổng Toàn Phần Y Sĩ Y Học Cổ Truyền (GEMS & LIMES) — v3.1 (Quy mô 200.000 học viên)

## 1. Kiến trúc chịu tải cao & chống mất dữ liệu (v3.0)

1. **Tự động phân vùng lưu trữ (Auto-Sharding mỗi 50.000 dòng)**:
   - Khi tab chính chạm 50.000 hồ sơ, hệ thống tự động tạo phân vùng tiếp theo (`DanhSach_HocBong_P2`, `P3`, `P4`...) để đảm bảo không bao giờ chạm giới hạn 10 triệu ô của Google Sheets hay bị chậm bảng tính.
2. **Xác minh kết quả thi 3 Level siêu tốc — không làm nghẽn Apps Script**:
   - Chỉ mục Hash phân mảnh lưu trong `CacheService` (10 phút) + trigger làm mới định kỳ mỗi 10 phút giúp tra cứu mất `< 50ms`, **không mở 3 file Google Sheet ngoài** trong lúc cao điểm đăng ký.
   - Trên trình duyệt học viên có bộ nhớ đệm phiên (`EXAM_SESSION_CACHE`) và khóa chống bấm liên tục — tránh gọi Apps Script nhiều lần cho cùng một SĐT/Email.
3. **Cơ chế chống mất dữ liệu học viên 3 lớp**:
   - **Lớp 1 (Lưu tạm trên máy học viên)**: Trước khi gửi, toàn bộ nội dung hồ sơ được lưu tạm an toàn trên trình duyệt; nếu rớt mạng 4G/Wi-Fi, thanh **Khôi phục thông tin** tự hiện ra để gửi lại chỉ bằng 1 chạm.
   - **Lớp 2 (Tự động gửi lại có giãn cách)**: Nếu máy chủ đang đông lượt đăng ký, hệ thống tự động thử lại tối đa 3 lần (1.5s → 3s → 5s) kèm mã định danh `clientRequestId` (Idempotency Key) đảm bảo **không ghi trùng, không mất đơn**.
   - **Lớp 3 (Kiểm tra trùng SĐT bằng `TextFinder` C++ gốc + Cache O(1))**: Chỉ giữ `LockService` đúng lúc ghi dòng (`< 200ms`), tăng gấp 10 lần khả năng chịu tải đồng thời.
4. **Nền nước tinh khiết 3D chân thật (HTML5 Canvas 60FPS)**:
   - Hiệu ứng dải ánh sáng khúc xạ mặt nước (caustics), bọt khí đa tầng chiều sâu và gợn sóng đồng tâm tương tác nhẹ theo con trỏ/chạm màn hình.

## 2. Hướng dẫn cập nhật nhanh (2 bước)

1. **Apps Script**: Dán nội dung `Code.gs` (v3.0) → **Triển khai → Quản lý các bản triển khai → Chỉnh sửa → chọn Phiên bản mới → Triển khai**. Sau đó trong menu Google Sheet Master: **GEMS Học Bổng - Quản Trị → Cài đặt tự động sao lưu & làm mới Cache** (để Cache 3 file thi luôn nóng sẵn).
2. **GitHub Pages**: Tải đè `index.html`, `quantri.html`, `README.md` lên kho `HocBongYSiYHocCoTruyen` (**giữ nguyên `config.js`** hiện tại trên GitHub).

## Nâng cấp v3.1 (Trải nghiệm tra cứu 3 Level & Xác nhận gửi Đại Sứ)
- Căn giữa nút **Kiểm tra kết quả thi 3 Level** nổi bật.
- Tự động bật **Popup thông báo BTC** khi có Level chưa đạt, hiển thị đúng **danh sách phát video bài giảng** và **link trang thi lại** của từng Level chưa đạt kèm nút **Copy**, **Lưu ghi chú (.txt)** và **Thi lại ngay** + thông tin Zalo BTC (`0947214386 – Tú Quỳnh`).
- Khi **ĐẠT ĐỦ 3 LEVEL**, hiển thị nút **Chụp Màn Hình Xác Nhận 3 Level (Gửi Quý Đại Sứ)** tự động xuất ảnh PNG sắc nét (tải về máy, chia sẻ hoặc nhấn giữ lưu ảnh ngay trên Zalo/điện thoại).
- Gỡ bỏ cụm 2 logo tròn đặt cạnh nhau ở chân trang để chân trang gọn gàng hơn, giữ nguyên cụm nút Social có màu.

## Nâng cấp v3.2 (Chân trang không logo + Tối ưu chịu tải đồng thời & tra cứu siêu nhanh chính xác)
- Gỡ bỏ hoàn toàn 2 ảnh logo ở phần chân trang (thay bằng biểu tượng vector đồng bộ sắc nét trong cụm nút liên kết).
- **Chỉ mục Hash 64 phân vùng (64-Bucket Cache)** + **Direct Query Cache (<10ms)** + **Cache cấu hình `CauHinh_HeThong`**: khi hàng trăm người truy cập và kiểm tra kết quả thi 3 Level cùng lúc, máy chủ không cần mở Google Sheet hay giải mã bảng lớn.
- **Liên kết danh tính chéo (Cross-Level Identity Linking)**: nếu học viên thi Level 1 bằng Email và Level 2 bằng SĐT, hệ thống tự động liên kết chéo để trả về kết quả chính xác nhất.
- **Làm mới Cache cuốn chiếu mỗi 5 phút** (TTL 30 phút) đảm bảo bộ nhớ đệm luôn nóng 100%, không bị hụt cache giờ cao điểm, kết hợp tự động thử lại 2 lần trên trình duyệt.
