require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const mysql = require('mysql2/promise');

const IS_PROD = process.env.NODE_ENV === 'production';

// Không để mật khẩu mặc định trong code: bắt buộc cấu hình trong .env
if (!process.env.DB_PASSWORD) console.warn('CẢNH BÁO: chưa đặt DB_PASSWORD trong .env.');
if (IS_PROD && !process.env.ADMIN_PASSWORD) {
  console.error('LỖI: chạy production thì bắt buộc đặt ADMIN_PASSWORD trong .env.');
  process.exit(1);
}

const pool = mysql.createPool({
  host: process.env.DB_HOST || '127.0.0.1',
  user: process.env.DB_USER || 'clinic',
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'clinic_management',
  charset: 'utf8mb4',
  dateStrings: true,
  waitForConnections: true,
  connectionLimit: 10,
});

const app = express();
app.set('trust proxy', 1); // đứng sau Nginx: lấy đúng IP người dùng
// Giao diện và API cùng một địa chỉ nên không cần CORS; chỉ bật khi đặt CORS_ORIGIN trong .env
if (process.env.CORS_ORIGIN) app.use(cors({ origin: process.env.CORS_ORIGIN.split(',') }));
app.use(express.json({ limit: '100kb' }));
// Không cho trình duyệt/proxy lưu cache kết quả API (tránh giờ trống bị cũ sau khi hủy lịch)
app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

// Tự dò thư mục giao diện: backend/public (chạy riêng) hoặc ../frontend (đúng bố cục repo)
const staticDir = [path.join(__dirname, 'public'), path.join(__dirname, '..', 'frontend')].find((d) => fs.existsSync(d)) || path.join(__dirname, 'public');
// Trang chủ là cổng bệnh nhân; trang quản trị ở /admin (đặt trước express.static để "/" không rơi vào index.html)
app.get('/', (req, res) => res.sendFile(path.join(staticDir, 'benhnhan.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(staticDir, 'index.html')));
app.use(express.static(staticDir));

const q = (sql, params = []) => pool.query(sql, params).then(([r]) => r);
const tx = async (fn) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
};

// Trigger báo lỗi bằng SIGNAL SQLSTATE '45000' -> trả nguyên thông báo cho GUI
function toHttpError(e) {
  if (e.sqlState === '45000') return [400, e.sqlMessage];
  const map = {
    ER_DUP_ENTRY: [409, 'Dữ liệu bị trùng (vi phạm ràng buộc UNIQUE).'],
    ER_ROW_IS_REFERENCED_2: [409, 'Không thể xóa vì dữ liệu đang được sử dụng ở bảng khác.'],
    ER_NO_REFERENCED_ROW_2: [400, 'Mã tham chiếu không tồn tại.'],
    ER_CHECK_CONSTRAINT_VIOLATED: [400, 'Giá trị vi phạm ràng buộc CHECK (giá bán > 0, tồn kho ≥ 0, số lượng > 0...).'],
    ER_BAD_NULL_ERROR: [400, 'Thiếu dữ liệu bắt buộc.'],
  };
  return map[e.code] || [500, e.sqlMessage || e.message];
}
const h = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    console.error(e);
    const [code, error] = toHttpError(e);
    res.status(code).json({ error });
  }
};


// ---------- Xác thực: quản trị (.env) và bệnh nhân (bảng TaiKhoan) ----------
const sessions = new Map(); // token -> { role: 'admin' | 'patient', id, exp }
const SESSION_MS = 8 * 3600 * 1000;
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
if (!process.env.ADMIN_PASSWORD) console.warn('CẢNH BÁO: đang dùng mật khẩu admin mặc định. Hãy đặt ADMIN_PASSWORD trong .env.');
const sha = (v) => crypto.createHash('sha256').update(String(v)).digest();
const safeEq = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const hashPw = (pw) => { const salt = crypto.randomBytes(16).toString('hex'); return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`; };
const checkPw = (pw, stored) => {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const a = Buffer.from(hash, 'hex'), b = crypto.scryptSync(String(pw), salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const newSession = (role, id) => {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { role, id, exp: Date.now() + SESSION_MS });
  return token;
};

// Chặn dò mật khẩu: tối đa 10 lần đăng nhập / 15 phút / mỗi IP
const attempts = new Map();
const WINDOW_MS = 15 * 60 * 1000;
const limitLogin = (req, res, next) => {
  const now = Date.now();
  const a = (attempts.get(req.ip) || []).filter((t) => now - t < WINDOW_MS);
  if (a.length >= 10) return res.status(429).json({ error: 'Thử đăng nhập quá nhiều lần. Vui lòng đợi 15 phút.' });
  a.push(now); attempts.set(req.ip, a);
  next();
};

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessions) if (v.exp < now) sessions.delete(k);
  for (const [k, v] of attempts) if (!v.some((t) => now - t < WINDOW_MS)) attempts.delete(k);
}, 600000).unref();

app.post('/api/auth/admin', limitLogin, h(async (req, res) => {
  const { tendangnhap, matkhau } = req.body;
  if (!(safeEq(tendangnhap, ADMIN_USER) && safeEq(matkhau, ADMIN_PASSWORD))) return res.status(401).json({ error: 'Sai tên đăng nhập hoặc mật khẩu.' });
  res.json({ token: newSession('admin', 0), ten: 'Quản trị viên' });
}));
app.post('/api/auth/dangnhap', limitLogin, h(async (req, res) => {
  const { tendangnhap, matkhau } = req.body;
  const tk = await q('SELECT t.matkhau, bn.id, bn.hoten FROM TaiKhoan t JOIN BenhNhan bn ON bn.id = t.benhnhan_id WHERE t.tendangnhap=?', [tendangnhap || '']);
  if (!tk.length || !checkPw(matkhau, tk[0].matkhau)) return res.status(401).json({ error: 'Sai tên đăng nhập hoặc mật khẩu.' });
  res.json({ token: newSession('patient', tk[0].id), ten: tk[0].hoten });
}));
app.post('/api/auth/dangky', h(async (req, res) => {
  const { hoten, ngaysinh, gioitinh, sdt, diachi, tendangnhap, matkhau } = req.body;
  if (!hoten || !ngaysinh) return res.status(400).json({ error: 'Cần nhập họ tên và ngày sinh.' });
  if (!/^[A-Za-z0-9_.]{3,30}$/.test(tendangnhap || '')) return res.status(400).json({ error: 'Tên đăng nhập 3–30 ký tự, chỉ gồm chữ không dấu, số, dấu _ và dấu chấm.' });
  if (String(matkhau || '').length < 6) return res.status(400).json({ error: 'Mật khẩu tối thiểu 6 ký tự.' });
  let id;
  try {
    id = await tx(async (c) => {
      const [r] = await c.query('INSERT INTO BenhNhan (hoten, ngaysinh, gioitinh, sdt, diachi) VALUES (?,?,?,?,?)',
        [hoten, ngaysinh, ['Nam', 'Nữ', 'Khác'].includes(gioitinh) ? gioitinh : 'Khác', sdt || null, diachi || null]);
      await c.query('INSERT INTO HoSoSucKhoe (benhnhan_id, ngaylap) VALUES (?, CURDATE())', [r.insertId]);
      await c.query('INSERT INTO TaiKhoan (benhnhan_id, tendangnhap, matkhau) VALUES (?,?,?)', [r.insertId, tendangnhap, hashPw(matkhau)]);
      return r.insertId;
    });
  } catch (e) {
    if (e.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'Tên đăng nhập đã tồn tại.' });
    throw e;
  }
  res.status(201).json({ token: newSession('patient', id), ten: hoten });
}));
app.post('/api/auth/dangxuat', (req, res) => {
  sessions.delete((req.headers.authorization || '').replace('Bearer ', ''));
  res.json({ ok: true });
});

// Mọi /api còn lại cần đăng nhập. /api/me/* chỉ dành cho bệnh nhân.
// Bệnh nhân chỉ được xem danh sách bác sĩ và giờ trống; còn lại là quyền của admin.
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/') || req.path === '/health' || req.path === '/webhook/sepay') return next();
  const s = sessions.get((req.headers.authorization || '').replace('Bearer ', ''));
  if (!s || s.exp < Date.now()) return res.status(401).json({ error: 'Chưa đăng nhập hoặc phiên đã hết hạn.' });
  req.user = s;
  if (req.path.startsWith('/me')) return s.role === 'patient' ? next() : res.status(403).json({ error: 'Không có quyền truy cập.' });
  const shared = req.method === 'GET' && (req.path === '/bacsi' || /^\/bacsi\/\d+\/lich-trong$/.test(req.path));
  if (s.role === 'admin' || shared) return next();
  res.status(403).json({ error: 'Không có quyền truy cập.' });
});

// ---------- CRUD: BenhNhan (kèm HoSoSucKhoe 1–1), BacSi, Thuoc ----------
const bnCols = ['hoten', 'ngaysinh', 'gioitinh', 'sdt', 'diachi'];
app.get('/api/benhnhan', h(async (req, res) => {
  const k = `%${req.query.q || ''}%`;
  res.json(await q('SELECT * FROM BenhNhan WHERE hoten LIKE ? OR sdt LIKE ? ORDER BY id DESC', [k, k]));
}));
app.post('/api/benhnhan', h(async (req, res) => {
  const id = await tx(async (c) => {
    const [r] = await c.query(`INSERT INTO BenhNhan (${bnCols.join(',')}) VALUES (?,?,?,?,?)`, bnCols.map((k) => req.body[k] || null));
    await c.query('INSERT INTO HoSoSucKhoe (benhnhan_id, ngaylap) VALUES (?, CURDATE())', [r.insertId]);
    return r.insertId;
  });
  res.status(201).json({ id });
}));
app.put('/api/benhnhan/:id', h(async (req, res) => {
  await q(`UPDATE BenhNhan SET ${bnCols.map((k) => `${k}=?`).join(',')} WHERE id=?`, [...bnCols.map((k) => req.body[k] || null), req.params.id]);
  res.json({ ok: true });
}));
app.delete('/api/benhnhan/:id', h(async (req, res) => {
  await tx(async (c) => {
    await c.query('DELETE FROM TaiKhoan WHERE benhnhan_id=?', [req.params.id]);
    await c.query('DELETE FROM HoSoSucKhoe WHERE benhnhan_id=?', [req.params.id]);
    await c.query('DELETE FROM BenhNhan WHERE id=?', [req.params.id]);
  });
  res.json({ ok: true });
}));

function crud(route, table, cols) {
  app.get(`/api/${route}`, h(async (req, res) => res.json(await q(`SELECT * FROM ${table} ORDER BY id DESC`))));
  app.post(`/api/${route}`, h(async (req, res) => {
    const r = await q(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, cols.map((c) => req.body[c] ?? null));
    res.status(201).json({ id: r.insertId });
  }));
  app.put(`/api/${route}/:id`, h(async (req, res) => {
    await q(`UPDATE ${table} SET ${cols.map((c) => `${c}=?`).join(',')} WHERE id=?`, [...cols.map((c) => req.body[c] ?? null), req.params.id]);
    res.json({ ok: true });
  }));
  app.delete(`/api/${route}/:id`, h(async (req, res) => {
    await q(`DELETE FROM ${table} WHERE id=?`, [req.params.id]);
    res.json({ ok: true });
  }));
}
// Bác sĩ: có thêm học vị, kinh nghiệm, phí khám, giới thiệu (phí khám dùng chung cho cổng bệnh nhân và hóa đơn)
const bsCols = ['hoten', 'chuyenkhoa', 'sdt', 'hocvi', 'kinhnghiem', 'phikham', 'gioithieu'];
const bsVals = (b) => [
  b.hoten, b.chuyenkhoa, b.sdt || null, b.hocvi || null,
  Number(b.kinhnghiem) || 0,
  b.phikham === '' || b.phikham == null ? 150000 : Number(b.phikham),
  b.gioithieu || null,
];
app.get('/api/bacsi', h(async (req, res) => res.json(await q('SELECT * FROM BacSi ORDER BY id DESC'))));
app.post('/api/bacsi', h(async (req, res) => {
  if (!req.body.hoten || !req.body.chuyenkhoa) return res.status(400).json({ error: 'Cần nhập họ tên và chuyên khoa.' });
  const r = await q(`INSERT INTO BacSi (${bsCols.join(',')}) VALUES (${bsCols.map(() => '?').join(',')})`, bsVals(req.body));
  res.status(201).json({ id: r.insertId });
}));
app.put('/api/bacsi/:id', h(async (req, res) => {
  await q(`UPDATE BacSi SET ${bsCols.map((c) => `${c}=?`).join(',')} WHERE id=?`, [...bsVals(req.body), req.params.id]);
  res.json({ ok: true });
}));
app.delete('/api/bacsi/:id', h(async (req, res) => {
  await q('DELETE FROM BacSi WHERE id=?', [req.params.id]);
  res.json({ ok: true });
}));
crud('thuoc', 'Thuoc', ['ten', 'donvi', 'giaban', 'tonkho', 'dinhmuccanhbao']);

app.get('/api/thuoc/ton-kho', h(async (req, res) =>
  res.json(await q('SELECT id, ten, donvi, tonkho, dinhmuccanhbao FROM Thuoc ORDER BY tonkho ASC'))));
const canhBao = h(async (req, res) => res.json(await q('SELECT * FROM CanhBaoTonKho ORDER BY 1 DESC LIMIT 30')));
app.get('/api/canhbao', canhBao);
app.get('/api/canhbao-tonkho', canhBao);

// ---------- Lịch khám ----------
// Chỉ các lịch còn hiệu lực mới chiếm giờ. Lịch 'đã hủy' luôn được coi là trống.
const TRANGTHAI_CHIEM_GIO = "trangthai IN ('đã đặt','đã khám')";

// Khung giờ còn trống (ca 30 phút, 08:00–17:00, nghỉ trưa 12:00–13:30)
app.get('/api/bacsi/:id/lich-trong', h(async (req, res) => {
  const { ngay } = req.query;
  if (!ngay) return res.status(400).json({ error: 'Thiếu tham số ngay (YYYY-MM-DD).' });
  const busy = await q(
    `SELECT TIME_FORMAT(ngaygio,'%H:%i') AS g FROM LichKham WHERE bacsi_id=? AND DATE(ngaygio)=? AND ${TRANGTHAI_CHIEM_GIO}`,
    [req.params.id, ngay]);
  const taken = new Set(busy.map((b) => b.g));
  const slots = [];
  for (let m = 480; m < 1020; m += 30) {
    if (m >= 720 && m < 810) continue;
    const g = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    slots.push({ gio: g, trong: !taken.has(g) });
  }
  res.json(slots);
}));

// lk.* đã gồm benhan_goc_id (lịch tái khám trỏ về bệnh án gốc; NULL = khám mới)
app.get('/api/lichkham', h(async (req, res) => res.json(await q(
  `SELECT lk.*, bs.hoten AS bacsi, bs.phikham AS phikham_bacsi, ba.id AS benhan_id, bn.hoten AS benhnhan
   FROM LichKham lk JOIN BacSi bs ON bs.id = lk.bacsi_id
   LEFT JOIN BenhAn ba ON ba.lichkham_id = lk.id
   LEFT JOIN BenhNhan bn ON bn.id = lk.benhnhan_id
   ORDER BY lk.ngaygio DESC`))));

// Phòng khám chỉ hẹn TÁI KHÁM cho bệnh nhân đã có bệnh án gốc.
// Lịch khám mới do bệnh nhân tự đặt ở /api/me/lichkham.
// trg_ChanTrungLich_Them chặn trùng giờ của cùng bác sĩ.
// Lịch đã hủy vẫn giữ UNIQUE(bacsi_id, ngaygio) nên xóa dòng đã hủy cùng giờ trước khi đặt lại.
app.post('/api/lichkham', h(async (req, res) => {
  const { bacsi_id, ngaygio, benhnhan_id, benhan_goc_id } = req.body;
  if (!benhnhan_id || !benhan_goc_id) return res.status(400).json({ error: 'Phòng khám chỉ hẹn tái khám: cần chọn bệnh nhân và bệnh án gốc. Lịch khám mới do bệnh nhân tự đặt.' });
  if (!bacsi_id || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ngaygio || '')) return res.status(400).json({ error: 'Thiếu bác sĩ hoặc giờ khám.' });
  if (new Date(ngaygio.replace(' ', 'T')) <= new Date()) return res.status(400).json({ error: 'Không thể hẹn lịch trong quá khứ.' });

  const goc = await q(
    `SELECT ba.benhan_goc_id, ba.ngaykham, hs.benhnhan_id
     FROM BenhAn ba JOIN HoSoSucKhoe hs ON hs.id = ba.hososuckhoe_id WHERE ba.id=?`, [benhan_goc_id]);
  if (!goc.length || String(goc[0].benhnhan_id) !== String(benhnhan_id)) return res.status(400).json({ error: 'Bệnh án gốc không thuộc bệnh nhân này.' });
  if (goc[0].benhan_goc_id) return res.status(400).json({ error: 'Phải chọn bệnh án gốc, không phải một lần tái khám.' });
  if (ngaygio.slice(0, 10) < goc[0].ngaykham) return res.status(400).json({ error: 'Ngày tái khám phải sau ngày khám của bệnh án gốc.' });

  const id = await tx(async (c) => {
    await c.query("DELETE FROM LichKham WHERE bacsi_id=? AND ngaygio=? AND trangthai='đã hủy'", [bacsi_id, ngaygio]);
    const [r] = await c.query('INSERT INTO LichKham (bacsi_id, benhnhan_id, benhan_goc_id, ngaygio) VALUES (?, ?, ?, ?)', [bacsi_id, benhnhan_id, benhan_goc_id, ngaygio]);
    return r.insertId;
  });
  res.status(201).json({ id });
}));
app.put('/api/lichkham/:id/huy', h(async (req, res) => {
  await q("UPDATE LichKham SET trangthai='đã hủy' WHERE id=?", [req.params.id]);
  res.json({ ok: true });
}));

// ---------- Bệnh án ----------
app.get('/api/benhan', h(async (req, res) => {
  const where = req.query.benhnhan_id ? 'WHERE bn.id = ?' : '';
  res.json(await q(
    `SELECT ba.*, bn.id AS benhnhan_id, bn.hoten AS benhnhan
     FROM BenhAn ba JOIN HoSoSucKhoe hs ON hs.id = ba.hososuckhoe_id JOIN BenhNhan bn ON bn.id = hs.benhnhan_id
     ${where} ORDER BY ba.id DESC`, req.query.benhnhan_id ? [req.query.benhnhan_id] : []));
}));
// Loại khám lấy từ lịch: lịch có benhan_goc_id là tái khám (trg_KiemTraBenhAnCha_Them vẫn kiểm tra);
// trg_CapNhatTrangThaiLich chuyển lịch sang 'đã khám'
app.post('/api/benhan', h(async (req, res) => {
  const { lichkham_id, ngaykham, chuandoan, ghichu } = req.body;
  let { benhnhan_id, benhan_goc_id } = req.body;
  if (lichkham_id) {
    const lk = await q('SELECT benhnhan_id, benhan_goc_id FROM LichKham WHERE id=?', [lichkham_id]);
    if (!lk.length) return res.status(400).json({ error: 'Lịch khám không tồn tại.' });
    if (lk[0].benhnhan_id) benhnhan_id = lk[0].benhnhan_id;
    benhan_goc_id = lk[0].benhan_goc_id; // không tin giá trị client gửi lên
  }
  const hs = await q('SELECT id FROM HoSoSucKhoe WHERE benhnhan_id=?', [benhnhan_id]);
  if (!hs.length) return res.status(400).json({ error: 'Bệnh nhân chưa có hồ sơ sức khỏe.' });
  const r = await q(
    'INSERT INTO BenhAn (hososuckhoe_id, lichkham_id, benhan_goc_id, ngaykham, chuandoan, ghichu) VALUES (?,?,?,?,?,?)',
    [hs[0].id, lichkham_id || null, benhan_goc_id || null, ngaykham || new Date().toISOString().slice(0, 10), chuandoan || null, ghichu || null]);
  if (lichkham_id) await q('UPDATE LichKham SET benhnhan_id=? WHERE id=? AND benhnhan_id IS NULL', [benhnhan_id, lichkham_id]);
  res.status(201).json({ id: r.insertId });
}));
app.get('/api/benhan/:id/tai-kham', h(async (req, res) =>
  res.json(await q('SELECT * FROM BenhAn WHERE benhan_goc_id=? ORDER BY ngaykham, id', [req.params.id]))));

// ---------- Đơn thuốc ----------
app.get('/api/donthuoc', h(async (req, res) => res.json(await q(
  `SELECT dt.id, dt.ngaylap, dt.benhan_id, bn.hoten AS benhnhan,
          COUNT(c.thuoc_id) AS so_loai, COALESCE(SUM(c.soluong * t.giaban), 0) AS tien
   FROM DonThuoc dt
   JOIN BenhAn ba ON ba.id = dt.benhan_id
   JOIN HoSoSucKhoe hs ON hs.id = ba.hososuckhoe_id
   JOIN BenhNhan bn ON bn.id = hs.benhnhan_id
   LEFT JOIN ChiTietDonThuoc c ON c.donthuoc_id = dt.id
   LEFT JOIN Thuoc t ON t.id = c.thuoc_id
   GROUP BY dt.id, dt.ngaylap, dt.benhan_id, bn.hoten ORDER BY dt.id DESC`))));
app.get('/api/donthuoc/:id', h(async (req, res) => res.json(await q(
  `SELECT t.ten, t.donvi, t.giaban, c.soluong, c.lieudung
   FROM ChiTietDonThuoc c JOIN Thuoc t ON t.id = c.thuoc_id WHERE c.donthuoc_id=?`, [req.params.id]))));
// sp_TaoDonThuoc chạy trong TRANSACTION: vượt tồn kho thì rollback cả đơn
app.post('/api/donthuoc', h(async (req, res) => {
  const { benhan_id, items } = req.body;
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'Đơn thuốc phải có ít nhất 1 loại thuốc.' });
  await q('CALL sp_TaoDonThuoc(?, ?)', [benhan_id, JSON.stringify(items)]);
  res.status(201).json({ ok: true });
}));

// ---------- Hóa đơn ----------
const hdSelect = `SELECT hd.*, lk.ngaygio, bs.hoten AS bacsi, bn.hoten AS benhnhan
  FROM HoaDon hd JOIN LichKham lk ON lk.id = hd.lichkham_id JOIN BacSi bs ON bs.id = lk.bacsi_id
  LEFT JOIN BenhNhan bn ON bn.id = lk.benhnhan_id`;
app.get('/api/hoadon', h(async (req, res) => res.json(await q(`${hdSelect} ORDER BY hd.id DESC`))));
// Lấy/tính hóa đơn của một lịch khám (gọi sp_TinhVienPhi nếu chưa thanh toán)
app.get('/api/hoadon/:lichkham_id', h(async (req, res) => {
  let r = await q(`${hdSelect} WHERE hd.lichkham_id=?`, [req.params.lichkham_id]);
  if (!r.length) return res.status(404).json({ error: 'Lịch khám này chưa có hóa đơn.' });
  if (r[0].trangthaithanhtoan !== 'đã thanh toán') {
    await q('CALL sp_TinhVienPhi(?)', [req.params.lichkham_id]);
    r = await q(`${hdSelect} WHERE hd.lichkham_id=?`, [req.params.lichkham_id]);
  }
  res.json(r[0]);
}));
app.post('/api/hoadon', h(async (req, res) => {
  const { lichkham_id } = req.body;
  // Phí khám lấy theo bác sĩ của lịch khám (không tin giá trị client gửi lên)
  const bs = await q('SELECT bs.phikham FROM LichKham lk JOIN BacSi bs ON bs.id = lk.bacsi_id WHERE lk.id=?', [lichkham_id]);
  if (!bs.length) return res.status(400).json({ error: 'Lịch khám không tồn tại.' });
  const phikham = bs[0].phikham;
  await tx(async (c) => {
    await c.query('INSERT INTO HoaDon (lichkham_id, phikham, tienthuoc, tongtien) VALUES (?, ?, 0, ?)', [lichkham_id, phikham, phikham]);
    await c.query('CALL sp_TinhVienPhi(?)', [lichkham_id]);
  });
  res.status(201).json({ ok: true });
}));
app.post('/api/hoadon/:lichkham_id/tinh', h(async (req, res) => {
  await q('CALL sp_TinhVienPhi(?)', [req.params.lichkham_id]);
  res.json({ ok: true });
}));
app.post('/api/hoadon/:id/thanhtoan', h(async (req, res) => {
  await q("UPDATE HoaDon SET trangthaithanhtoan='đã thanh toán' WHERE id=?", [req.params.id]);
  res.json({ ok: true });
}));

// ---------- Cổng bệnh nhân (/api/me/...) ----------
const meId = (req) => req.user.id;
app.get('/api/me', h(async (req, res) =>
  res.json((await q('SELECT id, hoten, ngaysinh, gioitinh, sdt, diachi FROM BenhNhan WHERE id=?', [meId(req)]))[0])));

app.get('/api/me/lichkham', h(async (req, res) => res.json(await q(
  `SELECT lk.id, lk.ngaygio, lk.trangthai, lk.benhan_goc_id, bs.hoten AS bacsi, bs.chuyenkhoa,
          hd.id AS hoadon_id, hd.phikham, hd.tienthuoc, hd.tongtien, hd.trangthaithanhtoan
   FROM LichKham lk JOIN BacSi bs ON bs.id = lk.bacsi_id
   LEFT JOIN HoaDon hd ON hd.lichkham_id = lk.id
   WHERE lk.benhnhan_id = ? ORDER BY lk.ngaygio DESC`, [meId(req)]))));

// Bệnh nhân tự chọn bác sĩ + giờ trống (khám mới). trg_ChanTrungLich_Them vẫn chặn trùng giờ.
app.post('/api/me/lichkham', h(async (req, res) => {
  const { bacsi_id, ngaygio } = req.body;
  if (!bacsi_id || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(ngaygio || '')) return res.status(400).json({ error: 'Thiếu bác sĩ hoặc giờ khám.' });
  if (new Date(ngaygio.replace(' ', 'T')) <= new Date()) return res.status(400).json({ error: 'Không thể đặt lịch trong quá khứ.' });
  const id = await tx(async (c) => {
    await c.query("DELETE FROM LichKham WHERE bacsi_id=? AND ngaygio=? AND trangthai='đã hủy'", [bacsi_id, ngaygio]);
    const [r] = await c.query('INSERT INTO LichKham (bacsi_id, benhnhan_id, ngaygio) VALUES (?, ?, ?)', [bacsi_id, meId(req), ngaygio]);
    return r.insertId;
  });
  res.status(201).json({ id });
}));
app.put('/api/me/lichkham/:id/huy', h(async (req, res) => {
  const r = await q("UPDATE LichKham SET trangthai='đã hủy' WHERE id=? AND benhnhan_id=? AND trangthai='đã đặt'", [req.params.id, meId(req)]);
  if (!r.affectedRows) return res.status(404).json({ error: 'Không thể hủy lịch này (đã khám hoặc không phải của bạn).' });
  res.json({ ok: true });
}));

app.get('/api/me/benhan', h(async (req, res) => res.json(await q(
  `SELECT ba.id, ba.ngaykham, ba.chuandoan, ba.ghichu, ba.benhan_goc_id
   FROM BenhAn ba JOIN HoSoSucKhoe hs ON hs.id = ba.hososuckhoe_id
   WHERE hs.benhnhan_id = ? ORDER BY ba.ngaykham DESC, ba.id DESC`, [meId(req)]))));

// Thanh toán hóa đơn bằng QR ngân hàng (VietQR + webhook SePay): xem payment.js
// Gồm: /api/me/hoadon/:id/qr, /api/me/hoadon/:id/trangthai, /api/webhook/sepay, /api/me/hoadon/:id/thanhtoan (chỉ demo)
require('./payment')(app, { q, h, meId });

// ---------- Đặt khám theo chuyên khoa / giờ / bác sĩ (bệnh nhân) ----------
// Cần chạy Clinic_Management_DoctorProfile.sql trước (thêm cột hocvi, kinhnghiem, phikham, gioithieu cho BacSi).
const BS_COLS = 'id, hoten, chuyenkhoa, hocvi, kinhnghiem, phikham, gioithieu';
const pad2 = (n) => String(n).padStart(2, '0');

// Danh sách chuyên khoa kèm số bác sĩ
app.get('/api/me/chuyenkhoa', h(async (req, res) => res.json(await q(
  'SELECT chuyenkhoa AS ten, COUNT(*) AS so_bacsi FROM BacSi GROUP BY chuyenkhoa ORDER BY chuyenkhoa'))));

// Bác sĩ (lọc theo chuyên khoa nếu có). Không trả số điện thoại cá nhân của bác sĩ.
app.get('/api/me/bacsi', h(async (req, res) => {
  const kk = req.query.chuyenkhoa;
  res.json(await q(`SELECT ${BS_COLS} FROM BacSi ${kk ? 'WHERE chuyenkhoa=?' : ''} ORDER BY hoten`, kk ? [kk] : []));
}));

// Giờ trống theo chuyên khoa HOẶC theo một bác sĩ, trong 1 ngày.
// Trả về: { bacsi: [...], so_lich: {bacsi_id: số lịch trong ngày}, slots: [{ gio, bacsi_ids: [bác sĩ còn trống] }] }
// Ca 30 phút, 08:00–17:00, nghỉ trưa 12:00–13:30; ngày hôm nay chỉ trả các giờ chưa qua.
app.get('/api/me/lich-trong', h(async (req, res) => {
  const { ngay, chuyenkhoa, bacsi_id } = req.query;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ngay || '') || !(chuyenkhoa || bacsi_id)) {
    return res.status(400).json({ error: 'Cần ngay (YYYY-MM-DD) và chuyenkhoa hoặc bacsi_id.' });
  }
  const docs = await q(`SELECT ${BS_COLS} FROM BacSi WHERE ${bacsi_id ? 'id=?' : 'chuyenkhoa=?'} ORDER BY hoten`, [bacsi_id || chuyenkhoa]);
  if (!docs.length) return res.json({ bacsi: [], so_lich: {}, slots: [] });

  const busy = await q(
    `SELECT bacsi_id, TIME_FORMAT(ngaygio,'%H:%i') AS g FROM LichKham
     WHERE DATE(ngaygio)=? AND ${TRANGTHAI_CHIEM_GIO} AND bacsi_id IN (?)`, [ngay, docs.map((d) => d.id)]);
  const taken = new Set(busy.map((b) => `${b.bacsi_id}|${b.g}`));
  const so_lich = {};
  busy.forEach((b) => { so_lich[b.bacsi_id] = (so_lich[b.bacsi_id] || 0) + 1; });

  const now = new Date();
  const todayStr = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const slots = [];
  if (ngay >= todayStr) {
    for (let m = 480; m < 1020; m += 30) {
      if (m >= 720 && m < 810) continue;
      if (ngay === todayStr && m <= nowMin) continue;
      const g = `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
      slots.push({ gio: g, bacsi_ids: docs.filter((d) => !taken.has(`${d.id}|${g}`)).map((d) => d.id) });
    }
  }
  res.json({ bacsi: docs, so_lich, slots });
}));

// ---------- Thống kê doanh thu: gọi sp_ThongKeDoanhThu / sp_ThongKeDoanhThuTheoBacSi ----------
const thongKe = h(async (req, res) => {
  const tu = req.query.tu || req.query.tungay, den = req.query.den || req.query.denngay;
  if (!tu || !den) return res.status(400).json({ error: 'Cần tu và den (YYYY-MM-DD).' });
  const theoBacSi = req.query.kieu === 'bacsi';
  const rs = await q(`CALL ${theoBacSi ? 'sp_ThongKeDoanhThuTheoBacSi' : 'sp_ThongKeDoanhThu'}(?, ?)`, [tu, den]);
  const rows = Array.isArray(rs) && Array.isArray(rs[0]) ? rs[0] : [];
  res.json(rows.map((r) => ({ nhom: theoBacSi ? r.bacsi : r.ngay, so_hoa_don: r.so_hoa_don, doanh_thu: r.doanh_thu })));
});
app.get('/api/thongke', thongKe);
app.get('/api/baocao/doanh-thu', thongKe);

// ---------- Tổng quan ----------
app.get('/api/tongquan', h(async (req, res) => {
  const r = await q(`SELECT
    (SELECT COUNT(*) FROM BenhNhan) AS benhnhan,
    (SELECT COUNT(*) FROM LichKham WHERE DATE(ngaygio)=CURDATE() AND trangthai <> 'đã hủy') AS lich_homnay,
    (SELECT COUNT(*) FROM LichKham WHERE trangthai = 'đã đặt' AND DATE(ngaygio) >= CURDATE()) AS lich_cho_kham,
    (SELECT COUNT(*) FROM Thuoc WHERE tonkho < dinhmuccanhbao) AS thuoc_thap,
    (SELECT COUNT(*) FROM HoaDon WHERE trangthaithanhtoan = 'chưa thanh toán') AS cho_thanh_toan,
    (SELECT COALESCE(SUM(hd.tongtien),0) FROM HoaDon hd JOIN LichKham lk ON lk.id = hd.lichkham_id
      WHERE hd.trangthaithanhtoan = 'đã thanh toán' AND DATE_FORMAT(lk.ngaygio,'%Y-%m') = DATE_FORMAT(CURDATE(),'%Y-%m')) AS doanhthu_thang`);
  res.json(r[0]);
}));

app.get('/api/health', (req, res) => res.json({ message: 'Clinic Management API đang hoạt động' }));
// Chỉ bật db-test khi chạy máy cá nhân (đã yêu cầu đăng nhập admin, nhưng không cần thiết khi chạy thật)
if (!IS_PROD) app.get('/api/db-test', h(async (req, res) => res.json({ message: 'Kết nối MySQL thành công', data: await q('SELECT 1 AS ket_noi') })));

const PORT = process.env.PORT || 3000;
// Mặc định chỉ nghe nội bộ 127.0.0.1 (Nginx sẽ chuyển tiếp vào). Muốn truy cập từ máy khác trong mạng LAN: HOST=0.0.0.0
const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, async () => {
  console.log(`Clinic API chạy tại http://${HOST}:${PORT}  (giao diện: ${staticDir})`);
  try {
    await q('SELECT 1');
    console.log('Kết nối MySQL thành công.');
  } catch (e) {
    console.error('KHÔNG kết nối được MySQL:', e.sqlMessage || e.message);
    console.error('Kiểm tra file .env (DB_USER, DB_PASSWORD, DB_NAME) và MySQL đã chạy chưa.');
  }
});
