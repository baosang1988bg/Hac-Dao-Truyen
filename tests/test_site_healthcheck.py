from tools.site_healthcheck import format_markdown, run_healthcheck


def test_healthcheck_passes_when_api_covers_and_chapters_are_healthy():
    vi_chapter = (
        "# Chương 100: Đột phá cảnh giới\n\n"
        "Linh khí thiên địa hội tụ về phía đỉnh núi, từng luồng sáng xanh rực rỡ xoay tròn "
        "quanh thân thể thiếu niên. Sau ba năm bế quan khổ luyện, cuối cùng hắn cũng chạm tới "
        "cánh cửa của cảnh giới mới, khí thế tỏa ra chấn động cả một vùng sơn cốc rộng lớn."
    )

    def fake_get_json(url):
        if "/api/version" in url:
            return 200, {"commit_sha": "abc12345"}, ""
        if "/api/stats" in url:
            return 200, {"total_novels": 100}, ""
        if "/api/config" in url:
            return 200, {"contact_email": "lienhe@hacdaotruyen.com"}, ""
        if "/api/novels?" in url:
            return 200, [{"slug": "demo", "cover_url": "/api/covers/demo", "chapter_count": 100}], ""
        if "/api/updates" in url:
            return 200, {"items": [{"slug": "demo", "to_chapter": 100}]}, ""
        if "/api/novels/demo/chapters/100" in url:
            return 200, {"title": "Chương 100: Đột phá cảnh giới", "content": vi_chapter}, ""
        return 404, None, "HTTP 404"

    def fake_check_image(url):
        assert url == "https://hacdaotruyen.com/api/covers/demo"
        return 200, "image/webp", ""

    report = run_healthcheck(
        base_url="https://hacdaotruyen.com",
        get_json=fake_get_json,
        check_image=fake_check_image,
    )
    assert report["ok"] is True
    assert report["errors"] == []
    md = format_markdown(report)
    assert "✅ Site Healthcheck" in md


def test_healthcheck_fails_on_broken_cover_and_chinese_chapter():
    def fake_get_json(url):
        if "/api/novels?" in url:
            return 200, [{"slug": "bad-cover", "cover_url": "https://cdn.example.com/x.jpg", "chapter_count": 10}], ""
        if "/api/updates" in url:
            return 200, {"items": [{"slug": "bad-ch", "to_chapter": 5}]}, ""
        if "/api/novels/bad-ch/chapters/5" in url:
            return 200, {"title": "第五章", "content": "天地玄黄宇宙洪荒" * 30}, ""
        return 200, {}, ""

    def fake_check_image(_url):
        return 502, "text/plain", "HTTP 502"

    report = run_healthcheck(
        base_url="https://hacdaotruyen.com",
        get_json=fake_get_json,
        check_image=fake_check_image,
    )
    assert report["ok"] is False
    assert any("Ảnh bìa" in e for e in report["errors"])
    assert any("tiếng Việt" in e for e in report["errors"])
