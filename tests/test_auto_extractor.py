"""Unit tests cho crawlers/auto_extractor.py — tách chương & mục lục trên trang lạ chưa có rule."""

from crawlers.auto_extractor import extract_chapter_auto, extract_toc_auto


def test_extract_chapter_auto_picks_highest_cjk_density_block():
    html = """
    <html>
      <head><title>第88章 苍穹剑影 - 某未知小说网</title></head>
      <body>
        <header><nav><a href="/">首页</a><a href="/rank">排行</a><a href="/book/1">目录</a></nav></header>
        <div class="sidebar">
          <a href="/b/1">热门推荐小说一</a><a href="/b/2">热门推荐小说二</a>
          <a href="/b/3">热门推荐小说三</a><a href="/b/4">热门推荐小说四</a>
        </div>
        <main class="page-wrapper">
          <h2>第88章 苍穹剑影 (1/2)</h2>
          <section class="weird-unknown-body-box">
            <p>晨雾尚未散去，山巅之上却已剑气冲霄。陆沉缓缓吐出一口浊气，眸中闪过一缕金芒。</p>
            <p>经过整整三日苦修，他终于将青云剑诀第七重彻底融会贯通，体内真元如江河奔涌不息。</p>
            <p>“师兄，宗门长老传讯，命你即刻前往议事大殿！”门外传来小师弟急促的呼喊声。</p>
            <p>陆沉收剑入鞘，推开木门望向远方云海，心中隐隐察觉到一场风暴即将席卷整个东荒。</p>
            <div style="display:none">防盗隐藏文字不应该出现</div>
          </section>
          <div class="pager">
            <a href="/n/55/87.html">上一章</a>
            <a href="/n/55/88_2.html">下一页</a>
            <a href="/n/55/89.html">下一章</a>
          </div>
        </main>
        <div class="comments">用户评论区：好看！加油更新！</div>
      </body>
    </html>
    """
    res = extract_chapter_auto(html, "https://unknown-cn.example.net/n/55/88.html")
    assert res["title"] == "第88章 苍穹剑影"
    assert "晨雾尚未散去" in res["content"]
    assert "陆沉收剑入鞘" in res["content"]
    assert "防盗隐藏文字" not in res["content"]
    assert "热门推荐" not in res["content"]
    assert res["prev_url"] == "https://unknown-cn.example.net/n/55/87.html"
    assert res["next_page_url"] == "https://unknown-cn.example.net/n/55/88_2.html"
    assert res["next_url"] == "https://unknown-cn.example.net/n/55/89.html"


def test_extract_toc_auto_clusters_chapter_urls_and_strips_latest_header():
    chapter_links = "".join(
        f'<li><a href="/read/777/{i}.html">第{i}章 测试标题{i}</a></li>'
        for i in range(1, 25)
    )
    html = f"""
    <html>
      <head>
        <meta property="og:novel:book_name" content="太古神皇" />
        <meta property="og:novel:author" content="墨染流年" />
        <meta property="og:description" content="一部关于少年逆天改命的玄幻长篇。" />
      </head>
      <body>
        <div class="top-nav">
          <a href="/">首页</a><a href="/rank/1.html">排行</a><a href="/login">登录</a>
        </div>
        <div class="latest-box">
          <a href="/read/777/24.html">第24章 测试标题24</a>
          <a href="/read/777/23.html">第23章 测试标题23</a>
          <a href="/read/777/22.html">第22章 测试标题22</a>
          <a href="/read/777/21.html">第21章 测试标题21</a>
        </div>
        <ul class="unknown-toc-list">
          {chapter_links}
        </ul>
        <div class="pagination"><a href="/read/777/index_2.html">下一页</a></div>
      </body>
    </html>
    """
    meta = extract_toc_auto(html, "https://unknown-cn.example.net/read/777/")
    assert meta["title"] == "太古神皇"
    assert meta["author"] == "墨染流年"
    assert len(meta["chapters"]) == 24
    assert [c["number"] for c in meta["chapters"][:3]] == [1, 2, 3]
    assert meta["chapters"][-1]["number"] == 24
    assert meta["next_toc_url"] == "https://unknown-cn.example.net/read/777/index_2.html"


def test_extract_chapter_auto_handles_body_direct_text_and_embedded_recommend_widget():
    # Case 1: site cổ điển viết thẳng chữ vào <body> kèm <br> (kiểu piaotia.com)
    body_html = (
        "<html><body><h1>第一章 风雷台</h1>"
        + ("九重天，云海间，风雷台，一线天！楚阳手持九劫剑傲立山巅。<br>" * 15)
        + "<div class='bottomlink'><a href='/1/2.html'>下一章</a></div></body></html>"
    )
    res_body = extract_chapter_auto(body_html, "https://classic.example.cn/1/1.html")
    assert "楚阳手持九劫剑" in res_body["content"]
    assert res_body["next_url"] == "https://classic.example.cn/1/2.html"

    # Case 2: site nhúng widget đề cử đầy link bên trong container chương (kiểu xbanxia.cc)
    rec_links = "".join(f"<a href='/b/{i}'>推荐热门小说标题很长很长{i}</a>" for i in range(40))
    embed_html = f"""
    <html><body>
      <div id="nr1">
        {"朱雀大陆乌云低压，半空中巨大法阵缓缓运转，灵力如潮水般涌动。" * 10}
        <div class="recommend-wrap">{rec_links}</div>
      </div>
    </body></html>
    """
    res_embed = extract_chapter_auto(embed_html, "https://modern.example.cc/books/1/1.html")
    assert "朱雀大陆乌云低压" in res_embed["content"]
    assert "推荐热门小说" not in res_embed["content"]
