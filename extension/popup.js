// popup.js — Hắc Đạo Truyện Extension (1-Click Import + Quick Translate)

const $ = id => document.getElementById(id);

let extractedData = null;
let authToken = "";

// ── Tab switching ─────────────────────────────────────────────────────────────

document.querySelectorAll(".tab-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
    btn.classList.add("active");
    $(`panel-${btn.dataset.tab}`).classList.add("active");
  });
});

// ── Load saved settings ───────────────────────────────────────────────────────

chrome.storage.sync.get(["apiKey", "model"], data => {
  if (data.apiKey) $("apiKey").value = data.apiKey;
  if (data.model) $("modelSelect").value = data.model;
  updateStatus(data.apiKey);
});

chrome.storage.local.get(["backendUrl", "hacdaoToken", "lastExtractedPage"], async data => {
  if (data.backendUrl) $("backendUrl").value = data.backendUrl;
  if (data.hacdaoToken) authToken = data.hacdaoToken;
  await refreshBackendStatus();
  await scanActiveTab(data.lastExtractedPage || null);
});

function updateStatus(key) {
  const dot = $("statusDot");
  const text = $("statusText");
  if (key && key.length > 10) {
    dot.className = "status-dot ok";
    text.textContent = "Sẵn sàng dịch ✓";
  } else {
    dot.className = "status-dot err";
    text.textContent = "Chưa cài API Key — dùng local backend hoặc nhập key";
  }
}

// ── Local Backend API helper (qua background service worker) ─────────────────

function callHacDaoApi(path, method = "GET", body = null) {
  const baseUrl = ($("backendUrl").value || "http://127.0.0.1:4444").trim();
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      { action: "hacdao:api", baseUrl, path, method, body, token: authToken },
      resp => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (resp?.success) resolve(resp.data);
        else reject(new Error(resp?.error || "Không kết nối được local backend"));
      }
    );
  });
}

async function refreshBackendStatus() {
  const baseUrl = ($("backendUrl").value || "http://127.0.0.1:4444").trim();
  chrome.storage.local.set({ backendUrl: baseUrl });
  const statusEl = $("backendStatus");

  if (!authToken) {
    statusEl.innerHTML = '<span style="color:#f5a623">🔒 Nhập ADMIN_PASSWORD để kết nối backend local</span>';
    $("authSection").style.display = "block";
    return;
  }

  try {
    const data = await callHacDaoApi("/api/import/extension/status", "GET");
    const novels = data.novels || [];
    statusEl.innerHTML = `<span style="color:#4ade80">● Đã kết nối (${novels.length} truyện sẵn có)</span> · <a href="#" id="logoutLink" style="color:#9ca3af">Đăng xuất</a>`;
    $("authSection").style.display = "none";

    const select = $("targetNovel");
    const currentVal = select.value;
    select.innerHTML = '<option value="__new__">+ Tạo truyện mới từ trang này</option>';
    for (const n of novels) {
      const opt = document.createElement("option");
      opt.value = n.slug;
      opt.textContent = `${n.title} (${n.total_chapters} ch.)`;
      select.appendChild(opt);
    }
    if (currentVal && [...select.options].some(o => o.value === currentVal)) {
      select.value = currentVal;
    }
    toggleNewNovelFields();

    const logoutLink = $("logoutLink");
    if (logoutLink) {
      logoutLink.addEventListener("click", e => {
        e.preventDefault();
        authToken = "";
        chrome.storage.local.remove(["hacdaoToken"], () => refreshBackendStatus());
      });
    }
  } catch (err) {
    statusEl.innerHTML = `<span style="color:#f87171">● Lỗi: ${escHtml(err.message)}</span>`;
    $("authSection").style.display = "block";
  }
}

$("loginBtn").addEventListener("click", async () => {
  const password = $("adminPassword").value;
  if (!password) {
    showToast("Nhập mật khẩu admin!", true);
    return;
  }
  try {
    const data = await callHacDaoApi("/api/auth/login", "POST", { password });
    authToken = data.token || "";
    if (!authToken) throw new Error("Backend không trả token");
    chrome.storage.local.set({ hacdaoToken: authToken });
    $("adminPassword").value = "";
    showToast("Đăng nhập thành công ✓");
    await refreshBackendStatus();
  } catch (err) {
    showToast("Đăng nhập lỗi: " + err.message, true);
  }
});

$("refreshBackendBtn").addEventListener("click", () => refreshBackendStatus());

function toggleNewNovelFields() {
  $("newNovelFields").style.display = $("targetNovel").value === "__new__" ? "block" : "none";
}
$("targetNovel").addEventListener("change", toggleNewNovelFields);

// ── Scan active tab DOM via extractor.js ──────────────────────────────────────

async function scanActiveTab(fallbackData = null) {
  const summaryEl = $("scanSummary");
  const detailsEl = $("scanDetails");
  summaryEl.innerHTML = '<span class="badge warn">Đang quét DOM tab hiện tại...</span>';

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url?.startsWith("http")) {
      summaryEl.innerHTML = '<span class="badge warn">Hãy mở một trang truyện Trung Quốc (http/https)</span>';
      detailsEl.textContent = "";
      return;
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["extractor.js"],
    });
    extractedData = results?.[0]?.result || fallbackData;
    if (!extractedData) {
      summaryEl.innerHTML = '<span class="badge warn">Không trích được dữ liệu DOM</span>';
      return;
    }

    const chCount = (extractedData.chapters || []).length;
    const bodyChars = (extractedData.chapter?.content_raw || "").length;
    const pageType = extractedData.pageType;

    if (pageType === "toc") {
      summaryEl.innerHTML = `<span class="badge">📚 Trang Mục lục · ${chCount} chương</span>`;
    } else if (pageType === "chapter") {
      summaryEl.innerHTML = `<span class="badge">📄 Trang Chương · ${bodyChars} ký tự</span>`;
    } else {
      summaryEl.innerHTML = `<span class="badge warn">⚠️ Chưa nhận diện rõ (${chCount} link / ${bodyChars} ký tự)</span>`;
    }

    const title = extractedData.meta?.original_title || extractedData.chapter?.original_title || "(Không rõ tiêu đề)";
    const author = extractedData.meta?.author ? ` · Tác giả: ${extractedData.meta.author}` : "";
    detailsEl.textContent = `${title}${author}`;

    if (extractedData.chapter?.chapter_number) {
      $("chapterNumberInput").value = extractedData.chapter.chapter_number;
    }
  } catch (err) {
    summaryEl.innerHTML = `<span class="badge warn">Không quét được tab: ${escHtml(err.message)}</span>`;
  }
}

$("rescanBtn").addEventListener("click", () => scanActiveTab());

// ── 1-Click Import Catalog / Chapter ──────────────────────────────────────────

function showImportSuccess(slug, msg) {
  const box = $("importResult");
  const readerUrl = `http://localhost:5173/novel/${encodeURIComponent(slug)}?ban=convert`;
  box.innerHTML = `${escHtml(msg)}<br><a href="${readerUrl}" target="_blank">👉 Mở đọc ngay trên Hắc Đạo Local</a>`;
  box.className = "import-result show";
}

$("importCatalogBtn").addEventListener("click", async () => {
  if (!authToken) { showToast("Hãy đăng nhập local backend trước!", true); return; }
  if (!extractedData) { showToast("Chưa quét được dữ liệu trang!", true); return; }

  const selected = $("targetNovel").value;
  const payload = {
    slug: selected === "__new__" ? "" : selected,
    title_vi: selected === "__new__" ? $("newNovelTitleVi").value.trim() : "",
    original_title: extractedData.meta?.original_title || "",
    author: extractedData.meta?.author || "",
    cover_url: extractedData.meta?.cover_url || "",
    genre: extractedData.meta?.genre || "",
    synopsis: extractedData.meta?.synopsis || "",
    source_url: extractedData.meta?.source_url || "",
    chapters: extractedData.chapters || [],
  };

  $("importCatalogBtn").disabled = true;
  $("importCatalogBtn").innerHTML = '<span class="spinner"></span>Đang nhập...';
  try {
    const res = await callHacDaoApi("/api/import/extension/catalog", "POST", payload);
    showToast(`Đã nhập ${res.total_chapters} chương ✓`);
    showImportSuccess(res.slug, `✅ ${res.created ? "Tạo mới" : "Cập nhật"} "${res.title}" — ${res.total_chapters} chương (+${res.added_chapters} mới).`);
    await refreshBackendStatus();
    $("targetNovel").value = res.slug;
    toggleNewNovelFields();
  } catch (err) {
    showToast("Lỗi nhập mục lục: " + err.message, true);
  } finally {
    $("importCatalogBtn").disabled = false;
    $("importCatalogBtn").textContent = "📥 Nhập mục lục";
  }
});

$("importChapterBtn").addEventListener("click", async () => {
  if (!authToken) { showToast("Hãy đăng nhập local backend trước!", true); return; }
  if (!extractedData?.chapter?.content_raw) {
    showToast("Không thấy nội dung chương trên tab này!", true);
    return;
  }

  let slug = $("targetNovel").value;
  if (slug === "__new__") {
    showToast("Hãy chọn 1 truyện đích (hoặc Nhập mục lục trước)!", true);
    return;
  }

  const chNum = parseInt($("chapterNumberInput").value, 10) || 1;
  const payload = {
    slug,
    chapter_number: chNum,
    original_title: extractedData.chapter.original_title || `Chương ${chNum}`,
    content_raw: extractedData.chapter.content_raw,
    source_url: extractedData.chapter.source_url || "",
    auto_convert: $("autoConvertCheck").checked,
  };

  $("importChapterBtn").disabled = true;
  $("importChapterBtn").innerHTML = '<span class="spinner"></span>Đang lưu...';
  try {
    const res = await callHacDaoApi("/api/import/extension/chapter", "POST", payload);
    const convText = res.converted_file ? " + đã convert bản ?ban=convert" : "";
    showToast(`Đã lưu chương ${res.chapter_number} ✓`);
    showImportSuccess(res.slug, `✅ Lưu chương ${res.chapter_number} (${res.chars} ký tự)${convText}.`);
  } catch (err) {
    showToast("Lỗi nhập chương: " + err.message, true);
  } finally {
    $("importChapterBtn").disabled = false;
    $("importChapterBtn").textContent = "⚡ Nhập chương này";
  }
});

// ── Toggle key visibility & Save settings (Tab 2) ────────────────────────────

$("toggleKey").addEventListener("click", () => {
  const input = $("apiKey");
  if (input.type === "password") {
    input.type = "text";
    $("toggleKey").textContent = "🙈";
  } else {
    input.type = "password";
    $("toggleKey").textContent = "👁";
  }
});

$("saveBtn").addEventListener("click", () => {
  const key = $("apiKey").value.trim();
  const model = $("modelSelect").value;
  if (!key) { showToast("Vui lòng nhập API Key!", true); return; }
  chrome.storage.sync.set({ apiKey: key, model }, () => {
    updateStatus(key);
    showToast("Đã lưu cài đặt ✓");
  });
});

// ── Quick translate (Tab 2) ───────────────────────────────────────────────────

$("translateBtn").addEventListener("click", async () => {
  const text = $("quickInput").value.trim();
  if (!text) { showToast("Nhập text cần dịch!", true); return; }
  const { model } = await chrome.storage.sync.get(["model"]);

  $("translateBtn").innerHTML = '<span class="spinner"></span>Đang dịch...';
  $("translateBtn").disabled = true;
  $("quickResult").innerHTML = '<span style="color:#888;font-size:12px">⏳ Đang gửi tới backend…</span>';
  $("quickResult").className = "quick-result show";
  $("copyBtn").style.display = "none";

  try {
    const result = await callViaBackend(model || "gemini-2.5-flash", text);
    const html = result.split("\n").filter(l => l.trim())
      .map(l => `<span style="display:block;margin-bottom:6px">${escHtml(l)}</span>`)
      .join("");
    $("quickResult").innerHTML = html;
    $("quickResult").className = "quick-result show";
    $("copyBtn").style.display = "block";
    $("copyBtn").dataset.text = result;
    showToast("Dịch thành công ✓");
  } catch (e) {
    $("quickResult").innerHTML = `<span style="color:#f87171">❌ ${escHtml(e.message)}</span>`;
    $("quickResult").className = "quick-result show";
    showToast("Lỗi: " + e.message.substring(0, 40), true);
  } finally {
    $("translateBtn").innerHTML = "🔥 Dịch ngay";
    $("translateBtn").disabled = false;
  }
});

$("quickInput").addEventListener("keydown", e => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") $("translateBtn").click();
});

$("copyBtn").addEventListener("click", () => {
  navigator.clipboard.writeText($("copyBtn").dataset.text)
    .then(() => showToast("Đã copy ✓"))
    .catch(() => showToast("Copy thất bại!", true));
});

async function callViaBackend(model, text) {
  const baseUrl = ($("backendUrl").value || "http://127.0.0.1:4444").trim().replace(/\/+$/, "");
  const resp = await fetch(`${baseUrl}/api/translate-quick`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, model }),
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    throw new Error(err?.detail || `HTTP ${resp.status} — Backend không phản hồi.`);
  }
  const data = await resp.json();
  return data?.result || "(Không có kết quả)";
}

function showToast(msg, isErr = false) {
  const t = $("toast");
  t.textContent = msg;
  t.className = "toast show" + (isErr ? " err" : "");
  setTimeout(() => { t.className = "toast"; }, 2500);
}

function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
