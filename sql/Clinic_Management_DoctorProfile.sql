USE clinic_management;

-- ============================================================
-- Hồ sơ bác sĩ cho cổng bệnh nhân: chạy 1 LẦN, SAU UserPortal.sql
-- (học vị, số năm kinh nghiệm, phí khám, giới thiệu).
-- ============================================================

ALTER TABLE BacSi
    ADD COLUMN hocvi      VARCHAR(80)   NULL AFTER chuyenkhoa,
    ADD COLUMN kinhnghiem INT           NOT NULL DEFAULT 0 AFTER hocvi,
    ADD COLUMN phikham    DECIMAL(12,2) NOT NULL DEFAULT 150000 AFTER kinhnghiem,
    ADD COLUMN gioithieu  VARCHAR(500)  NULL AFTER phikham,
    ADD CONSTRAINT chk_bacsi_kinhnghiem CHECK (kinhnghiem >= 0),
    ADD CONSTRAINT chk_bacsi_phikham    CHECK (phikham >= 0);

-- Cập nhật 2 bác sĩ mẫu (nội dung minh họa, sửa lại theo ý bạn)
UPDATE BacSi SET hocvi = 'Thạc sĩ, Bác sĩ', kinhnghiem = 12, phikham = 150000,
       gioithieu = 'Khám và điều trị các bệnh nội khoa thường gặp: hô hấp, tiêu hóa, huyết áp, tiểu đường. Tư vấn sức khỏe tổng quát cho mọi lứa tuổi.'
WHERE id = 1; -- Nguyễn Minh Đức (dùng id để không bị Safe Update Mode chặn)

UPDATE BacSi SET hocvi = 'Bác sĩ chuyên khoa I', kinhnghiem = 9, phikham = 150000,
       gioithieu = 'Chuyên khám trẻ em từ sơ sinh đến 15 tuổi: sốt, ho, tiêu hóa, dinh dưỡng và tiêm chủng. Tư vấn nuôi con khoa học cho phụ huynh.'
WHERE id = 2; -- Phạm Thị Lan

-- Thêm vài bác sĩ mẫu để danh sách chuyên khoa phong phú khi demo (bỏ qua nếu không cần)
INSERT INTO BacSi (hoten, chuyenkhoa, hocvi, kinhnghiem, phikham, gioithieu, sdt) VALUES
('Trần Quốc Hưng',   'Tim mạch',      'Tiến sĩ, Bác sĩ',        18, 250000, 'Chẩn đoán và điều trị tăng huyết áp, rối loạn nhịp, suy tim và bệnh mạch vành.', '0911000003'),
('Lê Thu Hà',        'Tim mạch',      'Bác sĩ chuyên khoa II',  14, 220000, 'Siêu âm tim, tầm soát nguy cơ tim mạch và theo dõi bệnh nhân sau can thiệp.',     '0911000004'),
('Võ Thanh Mai',     'Da liễu',       'Thạc sĩ, Bác sĩ',        8,  180000, 'Điều trị mụn, viêm da, dị ứng da, nấm da và chăm sóc da liễu thẩm mỹ.',           '0911000005'),
('Đặng Hoàng Nam',   'Tai Mũi Họng',  'Bác sĩ chuyên khoa I',   10, 170000, 'Khám viêm xoang, viêm họng, viêm tai giữa, nội soi tai mũi họng.',                '0911000006'),
('Nguyễn Ngọc Anh',  'Mắt',           'Bác sĩ chuyên khoa I',   7,  160000, 'Khám thị lực, cận viễn loạn, khô mắt, đau mắt đỏ và tầm soát bệnh võng mạc.',     '0911000007');

SELECT id, hoten, chuyenkhoa, hocvi, kinhnghiem, phikham FROM BacSi;
