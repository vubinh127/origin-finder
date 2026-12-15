# 🔎 Truy Nguồn Ảnh

Web app (tối ưu cho mobile): tải ảnh lên → tìm **ảnh gốc** trên Internet và đưa ra URL nguồn → nếu không có, đánh giá **ảnh có do AI tạo** hay không.

Dùng hoàn toàn bằng gói miễn phí, không cần thẻ tín dụng.

## Cách hoạt động

Có thể chọn tối đa 5 ảnh một lần (xử lý 2 ảnh song song); mỗi ảnh hiện một dòng kết quả, bấm vào để xem chi tiết.

1. **Trình duyệt** đọc metadata (C2PA, IPTC, dấu vết Midjourney/DALL·E/Stable Diffusion…), rồi nén ảnh về tối đa 1600px.
2. **`/api/analyze`** (Vercel Function):
   - upload ảnh tạm lên **ImgBB** (tự xóa sau 1 giờ) để có URL công khai
   - song song gọi **SerpApi Google Lens** (tìm ảnh trùng khớp) và **Sightengine genai** (xác suất AI)
   - chỉ giữ **ảnh chính xác**: nếu Lens không có kết quả trùng khớp, lấy thêm kết quả "visual" và so khớp điểm đặc trưng (ORB + RANSAC, [lib/match.js](lib/match.js)) để giữ lại các bản sao bị nén, cắt khác khung, ảnh chụp màn hình; ảnh chỉ trông giống bị loại
   - vẫn không có: lật ảnh trái/phải rồi tìm lại bằng Lens (người đăng lại hay lật ảnh để né tìm kiếm ngược); việc so khớp luôn thử cả chiều lật, và chịu được ảnh bị chỉnh sửa một phần (thêm mũ, dây đeo…) vì chỉ cần phần còn lại khớp hình học. Tắt bằng `MIRROR_SEARCH=0`
   - vẫn không có: tìm trên **Pinterest** (SerpApi Pinterest, chỉ tìm theo chữ) bằng từ khóa do **Gemini** viết từ ảnh (nếu có `GEMINI_API_KEY`, free) hoặc đoán từ tiêu đề kết quả Lens, rồi so khớp từng pin → báo người đăng, ngày đăng
   - xếp hạng nguồn gốc: độ phân giải cao, ngày đăng sớm, trang gốc (Flickr, Unsplash, báo chí…) được ưu tiên; trang đăng lại (Pinterest, shop…) bị hạ điểm
3. Hiển thị kết quả + nút tìm thủ công trên Google Lens / Bing / Yandex / TinEye (không tốn quota).

Tiết kiệm quota: cache theo hash ảnh (trình duyệt + server), giới hạn `DAILY_LIMIT_PER_IP` lượt/IP/ngày.

| Dịch vụ | Gói free | Mỗi lần phân tích tốn |
|---|---|---|
| SerpApi | 250 lượt/tháng | 1 lượt nếu Lens thấy ngay; tối đa 3 + số từ khóa Pinterest (Lens + Lens visual + Lens ảnh lật + Pinterest, mặc định tối đa 3 từ khóa) |
| Gemini (tùy chọn) | gói free của Google AI Studio | 1 request |
| Sightengine | ~2.000 operations/tháng | 1 |
| ImgBB | không giới hạn thực tế | 1 upload (2 nếu phải tìm bằng ảnh lật) |

## Chạy trên máy

Cần Node.js 20.12 trở lên.

```bash
cp .env.example .env.local   # rồi điền key vào .env.local
npm run dev                  # mở http://localhost:3000
```

Không có thư viện nào cần `npm install`.

## Lấy API key

- **ImgBB**: https://api.imgbb.com → *Get API key* → `IMGBB_KEY`
- **SerpApi**: https://serpapi.com/manage-api-key → `SERPAPI_KEY`
- **Sightengine**: https://dashboard.sightengine.com/api-credentials → `SIGHTENGINE_USER`, `SIGHTENGINE_SECRET`
- **Gemini** (tùy chọn, giúp tìm trên Pinterest tốt hơn): https://aistudio.google.com/apikey → `GEMINI_API_KEY`

## Deploy lên Vercel (miễn phí)

1. Đẩy thư mục này lên một repo GitHub (file `.env.local` đã được `.gitignore` bỏ qua).
2. Vào https://vercel.com/new → *Import* repo đó. Framework Preset: **Other**, không cần Build Command.
3. Mục **Environment Variables**: thêm 4 biến `IMGBB_KEY`, `SERPAPI_KEY`, `SIGHTENGINE_USER`, `SIGHTENGINE_SECRET`.
4. Bấm **Deploy**. Mỗi lần push lên GitHub, Vercel sẽ tự deploy lại.

Hoặc dùng CLI: `npx vercel` rồi `npx vercel env add ...` và `npx vercel --prod`.

## Giới hạn cần biết

- "Nguồn gốc" là **nơi có khả năng đăng đầu tiên**, không phải bằng chứng chắc chắn.
- Điểm AI là **xác suất**, có thể sai với ảnh đã nén/chỉnh sửa nhiều; metadata thường bị mạng xã hội xóa.
- Ảnh được lưu công khai trên ImgBB trong 1 giờ: không nên dùng với ảnh riêng tư/nhạy cảm.
- Giới hạn lượt/IP và cache lưu trong bộ nhớ của function, nên reset khi Vercel khởi động lại instance.
