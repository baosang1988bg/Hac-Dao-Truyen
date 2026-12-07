#!/usr/bin/env python3
"""
tools/converter/build_phrases_dict.py
-------------------------------------
Tạo bộ từ điển cụm từ `tools/converter/data/phrases_dict.json` sạch bản quyền
(từ bảng ngữ pháp/hư từ/thuật ngữ truyện mạng phổ biến) VÀ hỗ trợ người dùng tự nạp
file `VietPhrase.txt` / `Names.txt` cá nhân vào `tools/converter/data/local_phrases.json`
(đã được `.gitignore` để không commit dữ liệu bên thứ ba lên repo công khai).

Cách dùng:
  python tools/converter/build_phrases_dict.py
  python tools/converter/build_phrases_dict.py --import-vietphrase ~/VietPhrase.txt --import-names ~/Names.txt
"""

from __future__ import annotations

import argparse
import json
import re
from pathlib import Path

DATA_DIR = Path(__file__).resolve().parent / "data"
PHRASES_OUT = DATA_DIR / "phrases_dict.json"
LOCAL_PHRASES_OUT = DATA_DIR / "local_phrases.json"

_CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")

# Bộ cụm từ ngữ pháp, đại từ, động từ hội thoại, phó từ và thuật ngữ tiểu thuyết mạng
# phổ biến giúp bản Convert đọc tự nhiên thay vì rời rạc từng âm Hán-Việt đơn.
CORE_PHRASES: dict[str, str] = {
    # ── Đại từ & xưng hô ──
    "我们": "chúng ta", "你们": "các ngươi", "他们": "bọn họ", "她们": "các nàng",
    "它们": "chúng nó", "自己": "bản thân", "大家": "mọi người", "别人": "người khác",
    "人家": "người ta", "对方": "đối phương", "彼此": "lẫn nhau", "各位": "chư vị",
    "诸位": "chư vị", "阁下": "các hạ", "在下": "tại hạ", "前辈": "tiền bối",
    "晚辈": "vãn bối", "师兄": "sư huynh", "师姐": "sư tỷ", "师弟": "sư đệ",
    "师妹": "sư muội", "师父": "sư phụ", "师尊": "sư tôn", "宗主": "tông chủ",
    "长老": "trưởng lão", "弟子": "đệ tử", "道友": "đạo hữu", "大人": "đại nhân",
    "陛下": "bệ hạ", "殿下": "điện hạ", "公子": "công tử", "小姐": "tiểu thư",
    "姑娘": "cô nương", "少年": "thiếu niên", "少女": "thiếu nữ", "老者": "lão giả",
    "青年": "thanh niên", "男子": "nam tử", "女子": "nữ tử", "女人": "nữ nhân",
    "男人": "nam nhân", "孩子": "đứa trẻ", "父亲": "phụ thân", "母亲": "mẫu thân",
    "爷爷": "gia gia", "奶奶": "nãi nãi", "哥哥": "ca ca", "姐姐": "tỷ tỷ",
    "弟弟": "đệ đệ", "妹妹": "muội muội", "朋友": "bằng hữu", "兄弟": "huynh đệ",
    "敌人": "kẻ địch", "对手": "đối thủ", "强者": "cường giả", "高手": "cao thủ",
    "天才": "thiên tài", "废物": "phế vật", "家伙": "tên này", "小子": "tiểu tử",
    "丫头": "nha đầu", "老夫": "lão phu", "本座": "bổn tọa", "本尊": "bổn tôn",
    "属下": "thuộc hạ", "手下": "thủ hạ", "众人": "mọi người", "所有人": "tất cả mọi người",
    "某人": "ai đó", "有人": "có người", "没人": "không có ai", "没有人": "không có ai",

    # ── Chỉ thị & nghi vấn ──
    "这个": "cái này", "那个": "cái kia", "这些": "những thứ này", "那些": "những thứ kia",
    "这里": "nơi này", "那里": "nơi kia", "这边": "bên này", "那边": "bên kia",
    "这样": "như vậy", "那样": "như thế kia", "这么": "như thế này", "那么": "như vậy",
    "什么": "cái gì", "为什么": "tại sao", "怎么": "làm sao", "怎么样": "như thế nào",
    "怎么回事": "chuyện gì vậy", "哪里": "ở đâu", "哪儿": "ở đâu", "哪个": "cái nào",
    "多少": "bao nhiêu", "何时": "khi nào", "为何": "vì sao", "难道": "chẳng lẽ",
    "莫非": "chẳng lẽ", "是否": "có phải không", "是不是": "có phải là",

    # ── Phủ định & phán đoán ──
    "不是": "không phải", "没有": "không có", "不能": "không thể", "不会": "sẽ không",
    "不要": "đừng", "不用": "không cần", "不必": "không cần phải", "不敢": "không dám",
    "不知": "không biết", "不知道": "không biết", "不管": "bất kể", "不论": "bất luận",
    "不错": "không tệ", "不对": "không đúng", "不行": "không được", "不可": "không thể",
    "不可能": "không thể nào", "不得不": "không thể không", "不再": "không còn",
    "从未": "chưa từng", "从来没有": "chưa bao giờ", "无法": "không cách nào",
    "无力": "bất lực", "毫无": "không hề có", "并非": "không phải", "绝不": "tuyệt đối không",
    "决不": "quyết không", "根本不": "căn bản không", "根本没有": "căn bản không có",
    "居然": "vậy mà lại", "竟然": "vậy mà", "果然": "quả nhiên", "确实": "quả thực",
    "的确": "đích thực", "当然": "đương nhiên", "自然": "tự nhiên", "显然": "hiển nhiên",
    "似乎": "dường như", "好像": "hình như", "仿佛": "phảng phất", "大概": "đại khái",
    "或许": "có lẽ", "也许": "có lẽ", "可能": "có khả năng", "一定": "nhất định",
    "必须": "phải", "应该": "nên", "需要": "cần", "可以": "có thể", "能够": "có thể",
    "愿意": "bằng lòng", "想要": "muốn", "希望": "hy vọng", "准备": "chuẩn bị",

    # ── Liên từ & cấu trúc câu ──
    "但是": "nhưng mà", "可是": "nhưng mà", "不过": "tuy nhiên", "然而": "thế nhưng",
    "虽然": "tuy rằng", "尽管": "dù cho", "即使": "cho dù", "哪怕": "cho dù",
    "如果": "nếu như", "要是": "nếu như", "假如": "giả sử", "若是": "nếu như",
    "只要": "chỉ cần", "只有": "chỉ có", "除非": "trừ phi", "因为": "bởi vì",
    "由于": "do", "所以": "cho nên", "因此": "vì vậy", "于是": "thế là",
    "而且": "hơn nữa", "并且": "đồng thời", "甚至": "thậm chí", "不仅": "không chỉ",
    "不但": "không những", "而且还": "hơn nữa còn", "或者": "hoặc là", "还是": "hay là",
    "以及": "cũng như", "同时": "đồng thời", "另外": "ngoài ra", "此外": "ngoài ra",
    "总之": "tóm lại", "其实": "thực ra", "事实上": "trên thực tế", "毕竟": "dù sao",
    "反正": "dù sao đi nữa", "否则": "nếu không thì", "不然": "nếu không",
    "既然": "đã", "随着": "theo", "关于": "về", "对于": "đối với", "按照": "theo",
    "根据": "căn cứ vào", "通过": "thông qua", "除了": "ngoại trừ", "为了": "để",

    # ── Thời gian & phó từ tần suất ──
    "现在": "hiện tại", "如今": "hiện nay", "此刻": "giờ khắc này", "此时": "lúc này",
    "刚才": "vừa nãy", "刚刚": "vừa mới", "已经": "đã", "曾经": "từng",
    "正在": "đang", "马上": "lập tức", "立刻": "lập tức", "立即": "lập tức",
    "瞬间": "trong nháy mắt", "刹那": "chớp mắt", "片刻": "một lát", "一会儿": "một lúc",
    "很快": "rất nhanh", "渐渐": "dần dần", "慢慢": "chầm chậm", "缓缓": "từ từ",
    "突然": "đột nhiên", "忽然": "bỗng nhiên", "猛然": "bỗng nhiên", "猛地": "mạnh mẽ",
    "终于": "cuối cùng", "最终": "cuối cùng", "一直": "vẫn luôn", "总是": "luôn luôn",
    "从来": "từ trước đến nay", "永远": "vĩnh viễn", "再次": "lại một lần nữa",
    "重新": "lại", "继续": "tiếp tục", "依然": "vẫn", "仍然": "vẫn còn",
    "还是": "vẫn là", "终于": "cuối cùng", "以后": "sau này", "之后": "sau đó",
    "之前": "trước đó", "以前": "trước đây", "当时": "lúc bấy giờ", "今天": "hôm nay",
    "明天": "ngày mai", "昨天": "hôm qua", "今晚": "tối nay", "昨晚": "tối qua",
    "每天": "mỗi ngày", "这时": "lúc này", "这时候": "lúc này", "那时候": "lúc đó",
    "刚才": "vừa nãy", "顿时": "lập tức", "霎时间": "trong chớp mắt", "转眼间": "chớp mắt",

    # ── Mức độ & trạng thái ──
    "非常": "vô cùng", "十分": "vô cùng", "极其": "cực kỳ", "无比": "vô cùng",
    "特别": "đặc biệt", "尤其": "đặc biệt là", "完全": "hoàn toàn", "彻底": "triệt để",
    "稍微": "hơi", "微微": "hơi", "轻轻": "khẽ", "淡淡": "nhạt nhòa",
    "隐隐": "mơ hồ", "勉强": "miễn cưỡng", "几乎": "gần như", "简直": "quả thực",
    "稍微": "hơi", "更加": "càng thêm", "越发": "càng thêm", "越来越": "càng ngày càng",
    "甚至": "thậm chí", "至少": "ít nhất", "最多": "nhiều nhất", "左右": "khoảng",
    "大约": "khoảng", "全部": "toàn bộ", "所有": "tất cả", "一切": "mọi thứ",
    "任何": "bất kỳ", "每个": "mỗi", "许多": "rất nhiều", "很多": "rất nhiều",
    "不少": "không ít", "无数": "vô số", "一点": "một chút", "一些": "một ít",
    "稍微": "hơi", "十分": "rất", "相当": "khá là", "颇为": "khá là",

    # ── Hành động, biểu cảm & hội thoại thường gặp trong truyện mạng ──
    "说道": "nói", "笑道": "cười nói", "问道": "hỏi", "答道": "đáp",
    "叹道": "thở dài nói", "喝道": "quát lớn", "怒道": "giận dữ nói",
    "冷笑道": "cười lạnh nói", "沉声道": "trầm giọng nói", "轻声道": "khẽ nói",
    "淡淡道": "thản nhiên nói", "微微一笑": "mỉm cười", "摇了摇头": "lắc đầu",
    "点了点头": "gật đầu", "皱了皱眉": "nhíu mày", "皱眉": "nhíu mày",
    "冷哼": "hừ lạnh", "冷哼一声": "hừ lạnh một tiếng", "深吸一口气": "hít sâu một hơi",
    "叹了口气": "thở dài một tiếng", "睁开眼睛": "mở mắt ra", "闭上眼睛": "nhắm mắt lại",
    "抬起头": "ngẩng đầu lên", "低下头": "cúi đầu xuống", "转过身": "xoay người lại",
    "转身": "xoay người", "回头": "quay đầu lại", "伸出手": "đưa tay ra",
    "挥手": "vung tay", "摆手": "xua tay", "点头": "gật đầu", "摇头": "lắc đầu",
    "开口": "lên tiếng", "沉默": "im lặng", "愣住": "sững sờ", "一愣": "khẽ sững lại",
    "脸色": "sắc mặt", "神色": "thần sắc", "表情": "biểu cảm", "眼神": "ánh mắt",
    "目光": "ánh mắt", "视线": "tầm mắt", "眼眸": "đôi mắt", "瞳孔": "đồng tử",
    "嘴角": "khóe miệng", "眉头": "chân mày", "心中": "trong lòng", "心里": "trong lòng",
    "脑海": "trong đầu", "脑海中": "trong đầu", "身上": "trên người", "体内": "trong cơ thể",
    "手中": "trong tay", "手里": "trong tay", "眼前": "trước mắt", "面前": "trước mặt",
    "身后": "sau lưng", "周围": "xung quanh", "四周": "bốn phía", "远处": "phía xa",
    "半空": "giữa không trung", "天空": "bầu trời", "大地": "mặt đất", "地面": "mặt đất",
    "看到": "nhìn thấy", "看见": "nhìn thấy", "看着": "nhìn", "望向": "nhìn về phía",
    "盯着": "nhìn chằm chằm", "打量": "đánh giá", "扫视": "quét mắt nhìn",
    "听到": "nghe thấy", "听见": "nghe thấy", "听着": "nghe", "声音": "âm thanh",
    "感觉": "cảm giác", "感到": "cảm thấy", "觉得": "cảm thấy", "发现": "phát hiện",
    "察觉": "phát giác", "意识": "ý thức", "明白": "hiểu rõ", "清楚": "rõ ràng",
    "知道": "biết", "认为": "cho rằng", "以为": "tưởng rằng", "相信": "tin tưởng",
    "怀疑": "nghi ngờ", "担心": "lo lắng", "害怕": "sợ hãi", "震惊": "chấn kinh",
    "惊讶": "kinh ngạc", "吃惊": "giật mình", "惊喜": "vui mừng", "兴奋": "hưng phấn",
    "愤怒": "phẫn nộ", "平静": "bình tĩnh", "淡定": "bình tĩnh", "警惕": "cảnh giác",
    "紧张": "căng thẳng", "无奈": "bất đắc dĩ", "苦笑": "cười khổ", "冷笑": "cười lạnh",
    "大笑": "cười lớn", "微笑": "mỉm cười", "出现": "xuất hiện", "消失": "biến mất",
    "离开": "rời khỏi", "来到": "đi tới", "回到": "trở về", "进入": "tiến vào",
    "走出": "bước ra", "走来": "đi tới", "冲了过去": "lao tới", "冲向": "lao về phía",
    "后退": "lùi lại", "倒飞": "bay ngược ra", "闪避": "né tránh", "躲开": "tránh né",
    "攻击": "tấn công", "防御": "phòng ngự", "反击": "phản kích", "抵挡": "chống đỡ",
    "出手": "ra tay", "动手": "động thủ", "战斗": "chiến đấu", "厮杀": "chém giết",
    "斩杀": "chém giết", "击杀": "tiêu diệt", "击败": "đánh bại", "碾压": "nghiền ép",
    "逃跑": "chạy trốn", "追杀": "truy sát", "保护": "bảo vệ", "救下": "cứu lấy",
    "帮助": "giúp đỡ", "合作": "hợp tác", "交易": "giao dịch", "交换": "trao đổi",
    "获得": "nhận được", "得到": "đạt được", "失去": "đánh mất", "拥有": "sở hữu",
    "使用": "sử dụng", "施展": "thi triển", "催动": "thúc giục", "运转": "vận chuyển",
    "爆发": "bùng phát", "释放": "phóng thích", "吸收": "hấp thụ", "炼化": "luyện hóa",
    "突破": "đột phá", "提升": "nâng cao", "增强": "tăng cường", "恢复": "khôi phục",
    "受伤": "bị thương", "重伤": "trọng thương", "死亡": "tử vong", "复活": "hồi sinh",
    "变化": "biến hóa", "情况": "tình huống", "事情": "sự việc", "问题": "vấn đề",
    "结果": "kết quả", "原因": "nguyên nhân", "方法": "phương pháp", "办法": "biện pháp",
    "机会": "cơ hội", "选择": "lựa chọn", "决定": "quyết định", "计划": "kế hoạch",
    "目的": "mục đích", "秘密": "bí mật", "消息": "tin tức", "情报": "tình báo",
    "线索": "manh mối", "真相": "chân tướng", "世界": "thế giới", "天地": "thiên địa",
    "空间": "không gian", "时间": "thời gian", "地方": "địa phương", "区域": "khu vực",
    "城市": "thành phố", "城镇": "thị trấn", "村庄": "ngôi làng", "森林": "rừng rậm",
    "山脉": "dãy núi", "山谷": "thung lũng", "悬崖": "vách núi", "大殿": "đại điện",
    "房间": "căn phòng", "院子": "sân viện", "街道": "đường phố", "酒楼": "tửu lâu",
    "客栈": "khách điếm",

    # ── Thuật ngữ Tiên hiệp / Huyền huyễn / Hệ thống / Game ──
    "修仙": "tu tiên", "修炼": "tu luyện", "修士": "tu sĩ", "修真": "tu chân",
    "修为": "tu vi", "境界": "cảnh giới", "实力": "thực lực", "战力": "chiến lực",
    "天赋": "thiên phú", "资质": "tư chất", "血脉": "huyết mạch", "体质": "thể chất",
    "灵根": "linh căn", "灵气": "linh khí", "灵力": "linh lực", "真气": "chân khí",
    "真元": "chân nguyên", "元气": "nguyên khí", "神识": "thần thức", "神念": "thần niệm",
    "灵魂": "linh hồn", "元神": "nguyên thần", "丹田": "đan điền", "经脉": "kinh mạch",
    "气海": "khí hải", "功法": "công pháp", "武技": "võ kỹ", "法术": "pháp thuật",
    "神通": "thần thông", "秘术": "bí thuật", "剑诀": "kiếm quyết", "剑气": "kiếm khí",
    "剑意": "kiếm ý", "刀气": "đao khí", "拳风": "quyền phong", "掌印": "chưởng ấn",
    "阵法": "trận pháp", "禁制": "cấm chế", "符箓": "phù lục", "丹药": "đan dược",
    "灵丹": "linh đan", "灵草": "linh thảo", "灵药": "linh dược", "灵石": "linh thạch",
    "法宝": "pháp bảo", "灵宝": "linh bảo", "神器": "thần khí", "武器": "vũ khí",
    "兵器": "binh khí", "飞剑": "phi kiếm", "长剑": "trường kiếm", "储物袋": "túi trữ vật",
    "储物戒": "nhẫn trữ vật", "空间戒指": "nhẫn không gian", "秘境": "bí cảnh",
    "遗迹": "di tích", "洞府": "động phủ", "宗门": "tông môn", "门派": "môn phái",
    "家族": "gia tộc", "势力": "thế lực", "帝国": "đế quốc", "王朝": "vương triều",
    "妖兽": "yêu thú", "魔兽": "ma thú", "凶兽": "hung thú", "异兽": "dị thú",
    "灵兽": "linh thú", "神兽": "thần thú", "魔族": "Ma tộc", "妖族": "Yêu tộc",
    "人族": "Nhân tộc", "炼气": "Luyện Khí", "筑基": "Trúc Cơ", "金丹": "Kim Đan",
    "元婴": "Nguyên Anh", "化神": "Hóa Thần", "炼虚": "Luyện Hư", "合体": "Hợp Thể",
    "大乘": "Đại Thừa", "渡劫": "Độ Kiếp", "飞升": "phi thăng", "天劫": "thiên kiếp",
    "雷劫": "lôi kiếp", "心魔": "tâm ma", "闭关": "bế quan", "出关": "xuất quan",
    "系统": "hệ thống", "面板": "bảng thuộc tính", "属性": "thuộc tính",
    "等级": "đẳng cấp", "经验": "kinh nghiệm", "经验值": "điểm kinh nghiệm",
    "技能": "kỹ năng", "任务": "nhiệm vụ", "奖励": "phần thưởng", "提示": "thông báo",
    "叮": "Đinh", "宿主": "ký chủ", "玩家": "người chơi", "副本": "phó bản",
    "领地": "lãnh địa", "领主": "lãnh chúa", "背包": "túi đồ", "商店": "cửa hàng",
    "商城": "cửa hàng", "积分": "tích phân", "金币": "vàng", "道具": "đạo cụ",
    "装备": "trang bị", "品质": "phẩm chất", "稀有": "hiếm", "史诗": "sử thi",
    "传说": "truyền thuyết", "神话": "thần thoại", "升级": "thăng cấp",
    "进化": "tiến hóa", "融合": "dung hợp", "合成": "hợp thành", "强化": "cường hóa",
    "穿越": "xuyên không", "重生": "trọng sinh", "前世": "kiếp trước", "今生": "kiếp này",
    "外挂": "bàn tay vàng", "金手指": "ngón tay vàng",

    # ── Số từ & lượng từ hay gặp ──
    "一个": "một", "两个": "hai", "三个": "ba", "几个": "vài", "十个": "mười",
    "一次": "một lần", "两次": "hai lần", "一声": "một tiếng", "一眼": "một cái nhìn",
    "一步": "một bước", "一手": "một tay", "一剑": "một kiếm", "一拳": "một quyền",
    "一掌": "một chưởng", "一脚": "một cước", "一片": "một mảnh", "一道": "một đạo",
    "一阵": "một trận", "一股": "một luồng", "一丝": "một tia", "一缕": "một sợi",
    "一团": "một đoàn", "一座": "một tòa", "一颗": "một viên", "一枚": "một viên",
    "一把": "một thanh", "一件": "một món", "一本": "một quyển", "一张": "một tấm",
    "第一": "thứ nhất", "第二": "thứ hai", "第三": "thứ ba", "最后": "cuối cùng",
}


def parse_quicktranslator_file(path: Path) -> dict[str, str]:
    """Đọc file `VietPhrase.txt` hoặc `Names.txt` chuẩn QuickTranslator (`中文=nghĩa1/nghĩa2`)."""
    result: dict[str, str] = {}
    raw = path.read_bytes()
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = raw.decode("utf-16", errors="ignore")
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        zh, vi = line.split("=", 1)
        zh = zh.strip()
        vi = vi.strip()
        if not zh or not vi or not _CJK_RE.search(zh):
            continue
        # Lấy nghĩa đầu tiên nếu có nhiều nghĩa ngăn cách bởi '/'
        primary = vi.split("/", 1)[0].strip()
        if primary:
            result[zh] = primary
    return result


def build_core_phrases(out_path: Path = PHRASES_OUT) -> dict[str, str]:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    ordered = dict(sorted(CORE_PHRASES.items(), key=lambda kv: (-len(kv[0]), kv[0])))
    out_path.write_text(json.dumps(ordered, ensure_ascii=False, indent=2), encoding="utf-8")
    return ordered


def import_personal_dicts(
    vietphrase_path: Path | None = None,
    names_path: Path | None = None,
    out_path: Path = LOCAL_PHRASES_OUT,
) -> dict[str, str]:
    """Hợp nhất file VietPhrase.txt / Names.txt cá nhân vào `local_phrases.json` (gitignored)."""
    merged: dict[str, str] = {}
    if out_path.exists():
        try:
            merged.update(json.loads(out_path.read_text(encoding="utf-8")))
        except Exception:
            pass
    if vietphrase_path:
        merged.update(parse_quicktranslator_file(vietphrase_path))
    if names_path:
        # Names có độ ưu tiên cao hơn VietPhrase thông thường
        merged.update(parse_quicktranslator_file(names_path))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(merged, ensure_ascii=False), encoding="utf-8")
    return merged


def main():
    ap = argparse.ArgumentParser(description="Build phrases_dict.json hoặc nạp VietPhrase.txt cá nhân")
    ap.add_argument("--import-vietphrase", type=str, default="", help="Đường dẫn tới file VietPhrase.txt cá nhân")
    ap.add_argument("--import-names", type=str, default="", help="Đường dẫn tới file Names.txt cá nhân")
    args = ap.parse_args()

    core = build_core_phrases()
    print(f"[✓] Đã tạo {PHRASES_OUT} ({len(core)} cụm từ mở)")

    if args.import_vietphrase or args.import_names:
        vp = Path(args.import_vietphrase) if args.import_vietphrase else None
        nm = Path(args.import_names) if args.import_names else None
        merged = import_personal_dicts(vp, nm)
        print(f"[✓] Đã nạp từ điển cá nhân vào {LOCAL_PHRASES_OUT} ({len(merged)} mục, đã gitignore)")


if __name__ == "__main__":
    main()
