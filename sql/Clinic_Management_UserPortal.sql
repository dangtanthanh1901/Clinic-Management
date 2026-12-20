USE clinic_management;

-- ============================================================
-- Cong benh nhan (user): chay 1 LAN, SAU 5 file chinh
-- (CreateTables, Functions, Procedures, Triggers, SampleData).
-- ============================================================

-- 1. Gan lich kham truc tiep voi benh nhan (giong goi y ban dau cua de bai:
--    LichKham(id, benhNhan_id, bacSi_id, ngayGio, trangThai)).
ALTER TABLE LichKham
    ADD COLUMN benhnhan_id INT NULL AFTER bacsi_id,
    ADD CONSTRAINT fk_lichkham_benhnhan FOREIGN KEY (benhnhan_id) REFERENCES BenhNhan (id);

-- Dien benhnhan_id cho cac lich da co benh an (du lieu mau)
UPDATE LichKham lk
JOIN BenhAn ba ON ba.lichkham_id = lk.id
JOIN HoSoSucKhoe hs ON hs.id = ba.hososuckhoe_id
SET lk.benhnhan_id = hs.benhnhan_id;

-- 2. Tai khoan dang nhap cua benh nhan (mat khau luu dang bam scrypt, khong luu ban ro)
CREATE TABLE TaiKhoan (
    id          INT AUTO_INCREMENT PRIMARY KEY,
    benhnhan_id INT NOT NULL UNIQUE,
    tendangnhap VARCHAR(50) NOT NULL UNIQUE,
    matkhau     VARCHAR(255) NOT NULL,
    ngaytao     DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (benhnhan_id) REFERENCES BenhNhan (id)
) ENGINE = InnoDB;

SELECT id, bacsi_id, benhnhan_id, ngaygio, trangthai FROM LichKham;
