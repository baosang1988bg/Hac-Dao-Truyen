"""
tools/genre_taxonomy.py
-----------------------
Tách cột `novels.genre` (đang trộn thể loại + tag + trạng thái, lấy từ OPF
EPUB) thành:

  * genre  — tối đa 3 THỂ LOẠI CHÍNH trong danh sách cố định MAIN_GENRES
             (dùng cho chip lọc, badge thẻ truyện, BXH theo thể loại);
  * tags   — mọi nhãn còn lại (motif, tính cách nhân vật chính, văn phong,
             góc nhìn), đã chuẩn hoá cách viết và bỏ trùng;
  * status — nhãn "Hoàn thành"/"Full" chỉ dùng để nâng status lên 'completed'.

Nhãn rác (Truyện convert, Không rõ, Tất cả, other...) bị bỏ hẳn.

Hàm thuần, không I/O — test ở tests/test_genre_taxonomy.py. Công cụ sinh SQL:
tools/split_genre_tags.py.
"""
from __future__ import annotations

import re
import unicodedata

# Thứ tự = thứ tự hiển thị chip trên site.
MAIN_GENRES = [
    "Huyền Huyễn", "Tiên Hiệp", "Đô Thị", "Kiếm Hiệp", "Kỳ Huyễn", "Khoa Huyễn",
    "Võng Du", "Lịch Sử", "Quân Sự", "Đồng Nhân", "Linh Dị", "Mạt Thế",
    "Ngôn Tình", "Cạnh Kỹ", "Light Novel",
]

# Nhãn thô (đã gập dấu, thường) → thể loại chính.
_GENRE_ALIASES = {
    # Huyền Huyễn
    "huyen huyen": "Huyền Huyễn", "dong phuong huyen huyen": "Huyền Huyễn",
    "huyen ao": "Huyền Huyễn", "di the dai luc": "Huyền Huyễn", "cao vo the gioi": "Huyền Huyễn",
    "di the": "Huyền Huyễn", "di gioi": "Huyền Huyễn", "dong phuong": "Huyền Huyễn",
    "xuanhuan": "Huyền Huyễn", "fantasy": "Huyền Huyễn", "hac am huyen tuong": "Huyền Huyễn",
    "nguyen sinh huyen tuong": "Huyền Huyễn", "khac loai huyen tuong": "Huyền Huyễn",
    "vien co hong hoang": "Huyền Huyễn", "hong hoang": "Huyền Huyễn",
    # Tiên Hiệp
    "tien hiep": "Tiên Hiệp", "tu tien": "Tiên Hiệp", "huyen tuong tu tien": "Tiên Hiệp",
    "co dien tien hiep": "Tiên Hiệp", "co tien hiep": "Tiên Hiệp", "tu chan": "Tiên Hiệp",
    "tu chan van minh": "Tiên Hiệp", "than thoai tu chan": "Tiên Hiệp",
    "hien dai tu chan": "Tiên Hiệp", "tien hiep ky duyen": "Tiên Hiệp",
    "cultivation": "Tiên Hiệp", "xianxia": "Tiên Hiệp", "thuc son": "Tiên Hiệp",
    # Đô Thị
    "do thi": "Đô Thị", "do thi sinh hoat": "Đô Thị", "do thi di nang": "Đô Thị",
    "urban": "Đô Thị", "ngu nhac minh tinh": "Đô Thị", "thuong chien chuc trang": "Đô Thị",
    "hao mon the gia": "Đô Thị", "thanh xuan vuon truong": "Đô Thị",
    # Kiếm Hiệp
    "kiem hiep": "Kiếm Hiệp", "vo hiep": "Kiếm Hiệp", "vo hiep huyen tuong": "Kiếm Hiệp",
    "wuxia": "Kiếm Hiệp", "co vo tuong lai": "Kiếm Hiệp",
    # Kỳ Huyễn
    "ky huyen": "Kỳ Huyễn", "tay phuong ky huyen": "Kỳ Huyễn", "ky ao": "Kỳ Huyễn",
    "su thi ky huyen": "Kỳ Huyễn", "hien dai ma phap": "Kỳ Huyễn", "kiem du ma phap": "Kỳ Huyễn",
    "ky dieu the gioi": "Kỳ Huyễn", "ma phap huyen tinh": "Kỳ Huyễn", "tay phuong": "Kỳ Huyễn",
    # Khoa Huyễn
    "khoa huyen": "Khoa Huyễn", "khoa huyen khong gian": "Khoa Huyễn", "tinh te van minh": "Khoa Huyễn",
    "the gioi tuong lai": "Khoa Huyễn", "tien hoa bien di": "Khoa Huyễn", "co vo co giap": "Khoa Huyễn",
    "sieu cap khoa ky": "Khoa Huyễn", "thoi khong xuyen toa": "Khoa Huyễn", "scifi": "Khoa Huyễn",
    "sci-fi": "Khoa Huyễn",
    # Võng Du
    "vong du": "Võng Du", "hu nghi vong du": "Võng Du", "du hi": "Võng Du",
    "du hi di gioi": "Võng Du", "game": "Võng Du",
    # Lịch Sử
    "lich su": "Lịch Sử", "da su": "Lịch Sử", "gia khong lich su": "Lịch Sử",
    "lich su quan truong": "Lịch Sử", "lich su than thoai": "Lịch Sử", "vuong trieu tranh ba": "Lịch Sử",
    "tan han tam quoc": "Lịch Sử", "luong tong nguyen minh": "Lịch Sử", "luong tan tuy duong": "Lịch Sử",
    "co dai": "Lịch Sử", "history": "Lịch Sử",
    # Quân Sự
    "quan su": "Quân Sự", "lich su quan su": "Quân Sự", "dac chung binh": "Quân Sự",
    "chien tranh": "Quân Sự", "quan nhan": "Quân Sự",
    # Đồng Nhân
    "dong nhan": "Đồng Nhân", "dien sinh dong nhan": "Đồng Nhân", "fanfiction": "Đồng Nhân",
    # Linh Dị
    "linh di": "Linh Dị", "huyen nghi": "Linh Dị", "quy bi huyen nghi": "Linh Dị",
    "huyen nghi than quai": "Linh Dị", "quy quai": "Linh Dị", "trinh tham": "Linh Dị",
    "trinh tham thoi ly": "Linh Dị", "dao mo": "Linh Dị", "huyen hoc": "Linh Dị",
    "dan gian truyen thuyet": "Linh Dị",
    # Mạt Thế
    "mat the": "Mạt Thế", "mat the nguy co": "Mạt Thế", "linh khi khoi phuc": "Mạt Thế",
    # Ngôn Tình
    "ngon tinh": "Ngôn Tình", "hien dai ngon tinh": "Ngôn Tình", "co dai ngon tinh": "Ngôn Tình",
    "huyen huyen ngon tinh": "Ngôn Tình", "ngot sung": "Ngôn Tình", "ai tinh": "Ngôn Tình",
    "tinh yeu": "Ngôn Tình", "cung dau": "Ngôn Tình", "cung vi trach dau": "Ngôn Tình",
    "romance": "Ngôn Tình",
    # Cạnh Kỹ
    "canh ky": "Cạnh Kỹ", "the duc canh ky": "Cạnh Kỹ", "dien tu canh ky": "Cạnh Kỹ", "lol": "Cạnh Kỹ",
    # Light Novel
    "light novel": "Light Novel",
}

# Nhãn trạng thái → không phải thể loại; nâng status lên completed.
_STATUS_COMPLETED = {"hoan thanh", "full", "da hoan thanh", "completed"}

# Nhãn bỏ hẳn.
_DROP = {
    "truyen convert", "nhieu converter", "khong ro", "tat ca", "tieu thuyet", "other", "others",
    "khac", "unknown", "chua ro", "dang cap nhat", "tap phien", "sac", "sac hiep", "mary sue",
}

# Tag: gom cách viết khác nhau về 1 nhãn.
_TAG_ALIASES = {
    "xuyen khong": "Xuyên Qua", "xuyen viet": "Xuyên Qua", "xuyen toa": "Xuyên Qua",
    "trung sinh": "Trọng Sinh", "he thong luu": "Hệ Thống", "di nang": "Dị Năng",
    "di thuat sieu nang": "Dị Năng", "nhe nhom": "Nhẹ Nhàng", "ngot": "Ngọt Sủng",
    "sung": "Ngọt Sủng", "truyen nguoc": "Ngược", "thi khong xuyen toa": "Xuyên Qua",
    "phuong tay": "Phương Tây",
}

MAX_GENRES = 3
MAX_TAGS = 12


def fold(text: str) -> str:
    """Gập dấu + thường + gộp khoảng trắng (đ → d)."""
    s = unicodedata.normalize("NFD", str(text or ""))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    s = s.replace("đ", "d").replace("Đ", "D").lower()
    return re.sub(r"\s+", " ", s).strip()


def _title(label: str) -> str:
    """Viết hoa chữ đầu mỗi âm tiết (giữ nguyên chữ viết tắt toàn hoa)."""
    words = label.split()
    return " ".join(w if (w.isupper() and len(w) > 1) else w[:1].upper() + w[1:] for w in words)


SEPARATORS = re.compile(r"[,，、;；|/]+")


def split_labels(raw) -> list[str]:
    return [p.strip() for p in SEPARATORS.split(str(raw or "")) if p.strip()]


def classify(raw_genre: str, raw_tags: str = "") -> dict:
    """→ {'genre': 'A, B', 'tags': 'x, y', 'completed': bool}.

    `raw_tags` (cột tags hiện có, nếu đã từng tách) được gộp vào để chạy lại
    nhiều lần cho cùng kết quả (idempotent)."""
    genres: list[str] = []
    tags: list[str] = []
    seen_tags: set[str] = set()
    completed = False
    for label in split_labels(raw_genre) + split_labels(raw_tags):
        key = fold(label)
        if not key:
            continue
        if key in _STATUS_COMPLETED:
            completed = True
            continue
        if key in _DROP:
            continue
        main = _GENRE_ALIASES.get(key)
        if main:
            if main not in genres:
                genres.append(main)
            continue
        tag = _TAG_ALIASES.get(key) or _title(label)
        tkey = fold(tag)
        if tkey in seen_tags:
            continue
        seen_tags.add(tkey)
        tags.append(tag)
    # Giữ thứ tự xuất hiện của thể loại (nhãn đầu tiên trong OPF thường là chính).
    return {
        "genre": ", ".join(genres[:MAX_GENRES]),
        "tags": ", ".join(tags[:MAX_TAGS]),
        "completed": completed,
    }


# Chuỗi lỗi cũ của crawler — không phải dữ liệu thật, không tách.
KNOWN_BAD = "tien hiep, huyen huyen, do thi"


def is_known_bad(raw_genre: str) -> bool:
    return fold(raw_genre) == KNOWN_BAD
