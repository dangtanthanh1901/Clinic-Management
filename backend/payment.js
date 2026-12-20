// Thanh toán hóa đơn bằng QR ngân hàng (VietQR) + tự xác nhận qua webhook SePay.
// Luồng: bệnh nhân bấm Thanh toán -> hiện QR (số tiền + nội dung "HD<mã hóa đơn>")
//        -> quét bằng app ngân hàng bất kỳ, chọn ngân hàng, chuyển tiền
//        -> SePay báo về /api/webhook/sepay -> server đổi hóa đơn sang "đã thanh toán"
//        -> trang bệnh nhân (đang hỏi trạng thái mỗi 3 giây) tự báo thành công.
const crypto = require('crypto');

module.exports = function payment(app, { q, h, meId }) {
  const BANK = process.env.BANK_ID || '';            // ví dụ: MBBank, Vietcombank, TPBank...
  const ACC = process.env.BANK_ACCOUNT || '';        // số tài khoản nhận tiền của phòng khám
  const ACC_NAME = process.env.BANK_ACCOUNT_NAME || '';
  const API_KEY = process.env.SEPAY_API_KEY || '';   // khóa đặt khi tạo webhook trên SePay
  const DEMO = process.env.PAYMENT_DEMO === '1';     // bật để demo đồ án: có nút "giả lập đã chuyển tiền"

  if (!BANK || !ACC) console.warn('CẢNH BÁO: chưa đặt BANK_ID / BANK_ACCOUNT trong .env nên chưa tạo được mã QR.');
  if (!API_KEY) console.warn('CẢNH BÁO: chưa đặt SEPAY_API_KEY trong .env nên webhook thanh toán sẽ bị từ chối.');
  if (DEMO) console.warn('CẢNH BÁO: PAYMENT_DEMO=1, bệnh nhân có thể tự đánh dấu đã thanh toán. Không bật khi chạy thật.');

  const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
  const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
  const enc = encodeURIComponent;
  const noiDung = (id) => `HD${id}`;

  // Hóa đơn phải thuộc về bệnh nhân đang đăng nhập
  const hoaDonCuaToi = async (id, benhnhanId) => (await q(
    `SELECT hd.id, hd.tongtien, hd.trangthaithanhtoan
     FROM HoaDon hd JOIN LichKham lk ON lk.id = hd.lichkham_id
     WHERE hd.id = ? AND lk.benhnhan_id = ?`, [id, benhnhanId]))[0];

  // 1) Thông tin để hiện mã QR
  app.get('/api/me/hoadon/:id/qr', h(async (req, res) => {
    const hd = await hoaDonCuaToi(req.params.id, meId(req));
    if (!hd) return res.status(404).json({ error: 'Không tìm thấy hóa đơn.' });
    if (hd.trangthaithanhtoan === 'đã thanh toán') return res.json({ paid: true });
    if (!BANK || !ACC) return res.status(503).json({ error: 'Phòng khám chưa cấu hình tài khoản nhận tiền.' });
    const amount = Math.round(Number(hd.tongtien));
    if (!(amount > 0)) return res.status(400).json({ error: 'Hóa đơn chưa có số tiền cần thanh toán.' });
    const content = noiDung(hd.id);
    res.json({
      paid: false, amount, content, bank: BANK, account: ACC, name: ACC_NAME, demo: DEMO,
      url: `https://qr.sepay.vn/img?acc=${enc(ACC)}&bank=${enc(BANK)}&amount=${amount}&des=${enc(content)}`,
    });
  }));

  // 2) Trang bệnh nhân hỏi trạng thái định kỳ
  app.get('/api/me/hoadon/:id/trangthai', h(async (req, res) => {
    const hd = await hoaDonCuaToi(req.params.id, meId(req));
    if (!hd) return res.status(404).json({ error: 'Không tìm thấy hóa đơn.' });
    res.json({ paid: hd.trangthaithanhtoan === 'đã thanh toán' });
  }));

  // 3) Webhook SePay: tiền vào tài khoản -> đối chiếu nội dung "HD<id>" và số tiền
  //    (đã nằm ngoài kiểm tra đăng nhập, bảo vệ bằng API key ở header Authorization)
  app.post('/api/webhook/sepay', h(async (req, res) => {
    if (!API_KEY || !safeEq(req.headers.authorization || '', `Apikey ${API_KEY}`)) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const t = req.body || {};
    if (t.transferType !== 'in') return res.json({ success: true });
    const m = /HD(\d+)/i.exec(`${t.content || ''} ${t.description || ''}`);
    if (!m) return res.json({ success: true });
    // Chỉ cập nhật khi còn "chưa thanh toán" và tiền chuyển đủ -> gửi lại webhook nhiều lần vẫn an toàn
    const r = await q(
      "UPDATE HoaDon SET trangthaithanhtoan='đã thanh toán' WHERE id=? AND trangthaithanhtoan='chưa thanh toán' AND tongtien <= ?",
      [m[1], Number(t.transferAmount) || 0]);
    console.log(`Webhook SePay: HD${m[1]}, ${t.transferAmount} đ, ${r.affectedRows ? 'ĐÃ ghi nhận thanh toán' : 'không cập nhật (đã trả, sai số tiền hoặc không có hóa đơn)'}`);
    res.json({ success: true });
  }));

  // 4) Chỉ dùng để demo đồ án (PAYMENT_DEMO=1). Chạy thật thì bị chặn.
  app.post('/api/me/hoadon/:id/thanhtoan', h(async (req, res) => {
    if (!DEMO) return res.status(403).json({ error: 'Vui lòng thanh toán bằng cách quét mã QR.' });
    const hd = await hoaDonCuaToi(req.params.id, meId(req));
    if (!hd) return res.status(404).json({ error: 'Không tìm thấy hóa đơn.' });
    await q("UPDATE HoaDon SET trangthaithanhtoan='đã thanh toán' WHERE id=? AND trangthaithanhtoan='chưa thanh toán'", [hd.id]);
    res.json({ ok: true });
  }));
};
