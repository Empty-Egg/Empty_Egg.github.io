// Ứng dụng từ vựng và phrasal verbs chạy trong trình duyệt Android, không cần thư viện ngoài.
const STORAGE_KEY = "english-vocabulary-pocket-v1";
const CLOUD_SESSION_KEY = "english-vocabulary-cloud-session-v1";
const SEED_INITIALIZED_KEY = "english-vocabulary-seed-initialized-v1";
const SEED_ORIGIN_KEY = "english-vocabulary-seed-origin-v1";
const DEFAULT_REVIEW_COUNT = 5;
const appRoot = document.getElementById("app");
const importInput = document.getElementById("import-file");
// Đọc URL và khóa công khai từ file cloud-config.js; không dùng khóa service_role trên trình duyệt.
const cloudConfig = window.APP_CLOUD_CONFIG ?? {};
const supabaseUrl = String(cloudConfig.supabaseUrl ?? "").trim().replace(/\/+$/, "");
const supabaseApiKey = String(cloudConfig.anonKey ?? cloudConfig.publishableKey ?? "").trim();
const cloudConfigured = Boolean(supabaseUrl && supabaseApiKey);
let deferredInstallPrompt = null;
let cloudSyncTimer = null;
let loadedFromSeed = false;

// Chuẩn hóa chữ để so sánh câu trả lời không phân biệt hoa/thường.
function wordKey(value) {
  return String(value ?? "").trim().normalize("NFC").toLocaleLowerCase();
}

// Viết hoa ký tự đầu của từ vựng để các mục trong kho hiển thị đồng đều.
function capitalizeInitial(value) {
  const characters = Array.from(String(value ?? "").trim());
  if (!characters.length) return "";
  characters[0] = characters[0].toLocaleUpperCase("en-US");
  return characters.join("");
}

// Bỏ nhãn loại từ cuối đáp án để chấp nhận cả “run” lẫn “run (v)”.
function withoutPartOfSpeech(value) {
  return String(value ?? "").trim().replace(/\s*\([^()]*\)\s*$/, "").trim();
}

// So sánh đáp án bỏ qua nhãn trong ngoặc nhưng vẫn giữ nhãn đó khi hiển thị.
function typedWordMatches(guess, answer) {
  return wordKey(guess) === wordKey(answer)
    || wordKey(withoutPartOfSpeech(guess)) === wordKey(withoutPartOfSpeech(answer));
}

// Bảo đảm collocation hoặc idiom có chứa đúng từ gốc cần điền.
function containsWholeTerm(phrase, term) {
  const bareTerm = withoutPartOfSpeech(term);
  if (!bareTerm) return false;
  const escapedTerm = bareTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matcher = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapedTerm}(?=$|[^\\p{L}\\p{N}_])`, "iu");
  return matcher.test(String(phrase ?? ""));
}

// Che từ gốc trong collocation/idiom để tạo câu hỏi điền khuyết.
function maskHeadword(phrase, term) {
  const bareTerm = withoutPartOfSpeech(term);
  if (!bareTerm) return String(phrase ?? "").trim();
  const escapedTerm = bareTerm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const matcher = new RegExp(`(^|[^\\p{L}\\p{N}_])${escapedTerm}(?=$|[^\\p{L}\\p{N}_])`, "giu");
  return String(phrase ?? "").replace(matcher, "$1____");
}

// Chuyển giá trị thành số nguyên dương an toàn.
function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// Đọc danh sách từ nối từ cả mảng JSON lẫn chuỗi ngăn cách bằng dấu phẩy.
function normalizeConnectors(value) {
  const candidates = Array.isArray(value) ? value : String(value ?? "").split(/[;,]/);
  const found = new Set();
  return candidates.flatMap((candidate) => {
    const connector = String(candidate ?? "").trim();
    const key = wordKey(connector);
    if (!connector || found.has(key)) return [];
    found.add(key);
    return [connector];
  });
}

// Chuẩn hóa kho collocation/idiom; mỗi cụm giữ bộ đếm và định nghĩa riêng.
function normalizeExpressions(value) {
  return Array.isArray(value) ? value.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const word = capitalizeInitial(item.word ?? item.headword);
    const phrase = String(item.phrase ?? item.collocation ?? item.idiom ?? "").trim();
    const definition = String(item.definition ?? "").trim();
    if (!word || !phrase || !definition || !containsWholeTerm(phrase, word)) return [];
    const countValue = Number.parseInt(item.correct_count, 10);
    return [{
      word,
      phrase,
      definition,
      correct_count: Number.isFinite(countValue) ? Math.max(0, countValue) : 0,
      delete_after: positiveInteger(item.delete_after, 3),
    }];
  }) : [];
}

// Che connector trên cụm hiển thị nhưng không sửa từ/cụm gốc được lưu trong kho.
function maskConnectors(phrase, connectors) {
  let maskedPhrase = String(phrase ?? "").trim();
  let replacementCount = 0;
  const connectorKeys = new Set(connectors.map(wordKey));
  // Các connector tiếng Anh được nhập riêng nên thay từng từ hoàn chỉnh, không đụng "inside" khi tìm "in".
  maskedPhrase = maskedPhrase.replace(/[A-Za-z]+/g, (word) => {
    if (!connectorKeys.has(wordKey(word))) return word;
    replacementCount += 1;
    return "____";
  });
  // Nếu cụm chỉ lưu phần động từ, vẫn đặt chỗ trống để người học nhập connector.
  if (!replacementCount) maskedPhrase = (maskedPhrase + " ____").trim();
  return maskedPhrase.replace(/\s+/g, " ").trim();
}

// Chuyển JSON từ cả bản desktop cũ/mới và Android thành cùng cấu trúc dữ liệu.
function normalizeData(raw) {
  const legacyDeleteAfter = positiveInteger(raw?.settings?.delete_after, 3);
  const words = Array.isArray(raw?.words)
    ? raw.words.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const word = capitalizeInitial(item.word);
        const definition = String(item.definition ?? "").trim();
        if (!word || !definition) return [];
        const countValue = Number.parseInt(item.correct_count, 10);
        return [{
          word,
          definition,
          // Mỗi định nghĩa giữ bản dịch riêng, vì cùng một từ có thể đổi nghĩa.
          vietnamese_meaning: String(item.vietnamese_meaning ?? item.meaning_vi ?? item.translation ?? "").trim(),
          correct_count: Number.isFinite(countValue) ? Math.max(0, countValue) : 0,
          delete_after: positiveInteger(item.delete_after, legacyDeleteAfter),
        }];
      })
    : [];
  const phrasal_verbs = Array.isArray(raw?.phrasal_verbs)
    ? raw.phrasal_verbs.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const phrasal_verb = String(item.phrasal_verb ?? item.phrasalVerb ?? "").trim();
        const definition = String(item.definition ?? "").trim();
        const connectors = normalizeConnectors(item.connectors ?? item.connector);
        if (!phrasal_verb || !definition || !connectors.length) return [];
        const countValue = Number.parseInt(item.correct_count, 10);
        return [{
          phrasal_verb,
          definition,
          // Cho phép ghi thêm nghĩa tiếng Việt cho từng mục phrasal verb.
          vietnamese_meaning: String(item.vietnamese_meaning ?? item.meaning_vi ?? item.translation ?? "").trim(),
          connectors,
          correct_count: Number.isFinite(countValue) ? Math.max(0, countValue) : 0,
          delete_after: positiveInteger(item.delete_after, legacyDeleteAfter),
        }];
      })
    : [];
  const collocations = normalizeExpressions(raw?.collocations);
  const idioms = normalizeExpressions(raw?.idioms);
  return {
    words,
    phrasal_verbs,
    collocations,
    idioms,
    settings: {
      review_count: positiveInteger(raw?.settings?.review_count, DEFAULT_REVIEW_COUNT),
      review_scope: ["words", "phrasals", "expressions", "both", "all"].includes(raw?.settings?.review_scope)
        ? raw.settings.review_scope : "words",
      review_focus: ["connector", "cloze"].includes(raw?.settings?.review_focus) ? raw.settings.review_focus : "definition",
    },
  };
}

// Nạp dữ liệu đã lưu trên điện thoại; lần đầu sẽ bắt đầu bằng các kho trống.
function loadData() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    const current = saved ? normalizeData(JSON.parse(saved)) : normalizeData({});
    if (localStorage.getItem(SEED_INITIALIZED_KEY) === "1") return current;

    // Nạp kho từ file Python ở lần mở đầu nếu thiết bị chưa có mục nào.
    const initialData = normalizeData(window.APP_INITIAL_DATA ?? {});
    const useSeed = !hasSavedEntries(current) && hasSavedEntries(initialData);
    const firstData = useSeed ? initialData : current;
    if (useSeed) {
      loadedFromSeed = true;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(firstData));
      localStorage.setItem(SEED_ORIGIN_KEY, "1");
    }
    localStorage.setItem(SEED_INITIALIZED_KEY, "1");
    return firstData;
  } catch (error) {
    console.warn("Không thể đọc dữ liệu từ bộ nhớ trình duyệt:", error);
    return normalizeData({});
  }
}

// Khôi phục phiên đăng nhập đã mã hóa bằng HTTPS và lưu cục bộ trong trình duyệt này.
function loadCloudSession() {
  try {
    const saved = localStorage.getItem(CLOUD_SESSION_KEY);
    return saved ? JSON.parse(saved) : null;
  } catch (error) {
    console.warn("Không thể đọc phiên kho dùng chung:", error);
    return null;
  }
}

const state = {
  data: loadData(),
  seededLocal: loadedFromSeed,
  screen: "home",
  notice: "",
  noticeType: "",
  review: null,
  editing: null,
  setupScope: null,
  setupFocus: null,
  cloudSession: loadCloudSession(),
  cloudReady: false,
  cloudSnapshot: undefined,
  cloudConflict: null,
  cloudNotice: "",
  cloudNoticeType: "",
};

// Lưu ngay sau mỗi lần thêm mục, nhập file hoặc trả lời đúng.
function saveData(syncCloud = true) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.data));
    // Sau lần sửa/nhập đầu tiên, dữ liệu này không còn là bản mẫu ban đầu.
    if (state.seededLocal) {
      state.seededLocal = false;
      localStorage.removeItem(SEED_ORIGIN_KEY);
    }
    // Lưu cục bộ trước; nếu đang đăng nhập, đồng bộ cloud chạy nền sau thao tác.
    if (syncCloud) queueCloudSync();
    return true;
  } catch (error) {
    console.error("Không thể lưu dữ liệu:", error);
    window.alert("Không lưu được dữ liệu trên thiết bị. Hãy kiểm tra dung lượng trình duyệt.");
    return false;
  }
}

// Gửi yêu cầu REST tới dự án Supabase bằng khóa công khai và access token của tài khoản.
async function supabaseRequest(path, options = {}, requireSession = false) {
  if (!cloudConfigured) throw new Error("Chưa cấu hình cloud-config.js.");
  const headers = { apikey: supabaseApiKey, ...(options.headers ?? {}) };
  if (requireSession) {
    await ensureCloudSession();
    headers.Authorization = `Bearer ${state.cloudSession.access_token}`;
  }
  const response = await fetch(`${supabaseUrl}${path}`, { ...options, headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.msg || payload.message || payload.error_description || `Lỗi máy chủ (${response.status}).`);
  }
  return payload;
}

// Gửi yêu cầu đăng nhập, tạo tài khoản hoặc làm mới token qua Supabase Auth.
function supabaseAuth(path, body) {
  return supabaseRequest(`/auth/v1/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Lưu access token và refresh token riêng trên thiết bị đang đăng nhập.
function storeCloudSession(session) {
  state.cloudSession = session;
  try {
    if (session) localStorage.setItem(CLOUD_SESSION_KEY, JSON.stringify(session));
    else localStorage.removeItem(CLOUD_SESSION_KEY);
  } catch (error) {
    console.warn("Không thể lưu phiên kho dùng chung:", error);
  }
}

// Làm mới phiên gần hết hạn để thao tác cloud tiếp tục hoạt động.
async function ensureCloudSession() {
  const session = state.cloudSession;
  if (!session?.access_token || !session?.refresh_token) {
    throw new Error("Hãy đăng nhập lại vào kho dùng chung.");
  }
  if (Number(session.expires_at) > Date.now() + 60_000) return;
  const refreshed = await supabaseAuth("token?grant_type=refresh_token", {
    refresh_token: session.refresh_token,
  });
  storeCloudSession({
    ...session,
    ...refreshed,
    user: refreshed.user ?? session.user,
    expires_at: Date.now() + Number(refreshed.expires_in ?? 3600) * 1000,
  });
}

// Tạo một đối tượng phiên thống nhất từ kết quả đăng nhập hoặc tạo tài khoản.
function makeCloudSession(payload) {
  return {
    access_token: payload.access_token,
    refresh_token: payload.refresh_token,
    token_type: payload.token_type ?? "bearer",
    user: payload.user,
    expires_at: Date.now() + Number(payload.expires_in ?? 3600) * 1000,
  };
}

// Đọc kho của đúng tài khoản; chính sách RLS ở Supabase sẽ kiểm tra user_id.
async function readCloudData() {
  await ensureCloudSession();
  const userId = encodeURIComponent(state.cloudSession.user.id);
  const rows = await supabaseRequest(
    `/rest/v1/vocabulary_data?select=data&user_id=eq.${userId}&limit=1`,
    { method: "GET" },
    true,
  );
  return Array.isArray(rows) && rows.length ? normalizeData(rows[0].data) : null;
}

// Ghi đè kho của chính tài khoản đang đăng nhập bằng dữ liệu chuẩn hóa hiện tại.
async function writeCloudData(data) {
  await ensureCloudSession();
  const userId = state.cloudSession.user.id;
  await supabaseRequest("/rest/v1/vocabulary_data?on_conflict=user_id", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify({
      user_id: userId,
      data: normalizeData(data),
      updated_at: new Date().toISOString(),
    }),
  }, true);
}

// So sánh hai kho sau khi chuẩn hóa khoảng trắng/cấu trúc JSON của ứng dụng.
function sameCloudData(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) return left === right;
  return JSON.stringify(normalizeData(left)) === JSON.stringify(normalizeData(right));
}

// Trả về true nếu một trong bốn kho có ít nhất một mục lưu.
function hasSavedEntries(data) {
  return Boolean(data && (data.words.length || data.phrasal_verbs.length || data.collocations.length || data.idioms.length));
}

// Phục hồi kho sau đăng nhập, tự chọn chiều đồng bộ khi một phía còn trống.
async function reconcileCloudData() {
  if (!cloudConfigured || !state.cloudSession) return;
  state.cloudNotice = "Đang kiểm tra kho dùng chung…";
  state.cloudNoticeType = "";
  if (state.screen === "home") renderHome();
  try {
    const remoteData = await readCloudData();
    const localData = normalizeData(state.data);
    state.cloudReady = true;
    state.cloudSnapshot = remoteData;
    state.cloudConflict = null;

    if ((!remoteData || (!hasSavedEntries(remoteData) && state.seededLocal)) && hasSavedEntries(localData)) {
      // Tài khoản cloud chưa có kho: đưa dữ liệu đang có trên thiết bị lên lần đầu.
      await writeCloudData(localData);
      state.cloudSnapshot = localData;
      state.cloudNotice = "Đã đưa kho trên thiết bị lên kho dùng chung.";
      state.cloudNoticeType = "success";
    } else if (remoteData && (!hasSavedEntries(localData) || state.seededLocal)) {
      // Thiết bị mới hoặc chỉ có kho mẫu: ưu tiên kho cloud đã có của tài khoản.
      state.data = remoteData;
      saveData(false);
      state.cloudSnapshot = remoteData;
      state.cloudNotice = "Đã tải kho dùng chung về thiết bị này.";
      state.cloudNoticeType = "success";
    } else if (remoteData && sameCloudData(remoteData, localData)) {
      // Hai phía giống nhau nên không cần ghi lại dữ liệu.
      state.cloudNotice = "Kho trên thiết bị và kho dùng chung đã đồng bộ.";
      state.cloudNoticeType = "success";
    } else if (remoteData && hasSavedEntries(localData)) {
      // Giữ nguyên cả hai bản cho tới khi người dùng chọn bên muốn dùng.
      state.cloudConflict = remoteData;
      state.cloudNotice = "Kho trên thiết bị và kho dùng chung đều có dữ liệu khác nhau.";
      state.cloudNoticeType = "warning";
    } else {
      // Hai kho đều trống; ghi kho cục bộ để khởi tạo hàng dữ liệu cloud.
      await writeCloudData(localData);
      state.cloudSnapshot = localData;
      state.cloudNotice = "Kho dùng chung đã sẵn sàng.";
      state.cloudNoticeType = "success";
    }
  } catch (error) {
    state.cloudReady = false;
    state.cloudNotice = `Chưa kết nối được kho dùng chung: ${error.message}. Dữ liệu cục bộ vẫn dùng được.`;
    state.cloudNoticeType = "warning";
  }
  if (state.screen === "home") renderHome();
}

// Đồng bộ thay đổi cục bộ; nếu thiết bị khác đã sửa cloud, yêu cầu chọn bản muốn giữ.
async function syncCloudData(force = false) {
  if (!cloudConfigured || !state.cloudSession) return false;
  if (state.cloudConflict && !force) return false;
  const latestData = await readCloudData();
  const localData = normalizeData(state.data);
  const remoteChanged = !sameCloudData(latestData, state.cloudSnapshot);
  const localChanged = !sameCloudData(localData, state.cloudSnapshot);
  if (!force && state.cloudReady && remoteChanged && localChanged
    && !sameCloudData(latestData, localData)) {
    state.cloudConflict = latestData ?? normalizeData({});
    state.cloudSnapshot = latestData;
    state.cloudNotice = "Có thay đổi mới từ thiết bị khác. Chọn kho muốn giữ trước khi đồng bộ tiếp.";
    state.cloudNoticeType = "warning";
    if (state.screen === "home") renderHome();
    return false;
  }
  if (!force && state.cloudReady && remoteChanged && !localChanged) {
    // Nếu chỉ thiết bị khác thay đổi, tải bản mới về thay vì hỏi chọn bản.
    state.data = latestData ?? normalizeData({});
    saveData(false);
    state.cloudSnapshot = latestData;
    state.cloudConflict = null;
    state.cloudReady = true;
    state.cloudNotice = "Đã tải thay đổi mới từ kho dùng chung.";
    state.cloudNoticeType = "success";
    if (state.screen === "home") renderHome();
    return true;
  }
  if (!force && sameCloudData(latestData, localData)) {
    state.cloudSnapshot = localData;
    state.cloudConflict = null;
    state.cloudReady = true;
    state.cloudNotice = "Kho trên thiết bị và kho dùng chung đã đồng bộ.";
    state.cloudNoticeType = "success";
    if (state.screen === "home") renderHome();
    return true;
  }
  await writeCloudData(localData);
  state.cloudSnapshot = localData;
  state.cloudConflict = null;
  state.cloudReady = true;
  state.cloudNotice = "Đã đồng bộ kho dùng chung.";
  state.cloudNoticeType = "success";
  if (state.screen === "home") renderHome();
  return true;
}

// Gộp nhiều thao tác lưu liên tiếp thành một lần gửi cloud sau khi người dùng ngừng nhập.
function queueCloudSync() {
  if (!cloudConfigured || !state.cloudSession || !state.cloudReady || state.cloudConflict) return;
  window.clearTimeout(cloudSyncTimer);
  cloudSyncTimer = window.setTimeout(() => {
    syncCloudData().catch((error) => {
      state.cloudNotice = `Lưu cục bộ thành công; cloud chưa cập nhật: ${error.message}.`;
      state.cloudNoticeType = "warning";
      if (state.screen === "home") renderHome();
    });
  }, 700);
}

// Đăng nhập hoặc tạo tài khoản cloud mà không lưu mật khẩu vào thiết bị.
async function submitCloudAuth(form, createAccount) {
  if (!cloudConfigured) return;
  const formData = new FormData(form);
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  state.cloudNotice = createAccount ? "Đang tạo tài khoản…" : "Đang đăng nhập…";
  state.cloudNoticeType = "";
  renderHome();
  try {
    const payload = createAccount
      ? await supabaseAuth("signup", { email, password })
      : await supabaseAuth("token?grant_type=password", { email, password });
    if (!payload.access_token || !payload.refresh_token || !payload.user?.id) {
      state.cloudNotice = "Tài khoản đã được tạo. Hãy xác nhận email nếu được yêu cầu, rồi đăng nhập.";
      state.cloudNoticeType = "success";
      renderHome();
      return;
    }
    storeCloudSession(makeCloudSession(payload));
    state.cloudReady = false;
    state.cloudSnapshot = undefined;
    state.cloudConflict = null;
    await reconcileCloudData();
  } catch (error) {
    state.cloudNotice = `Không thể ${createAccount ? "tạo tài khoản" : "đăng nhập"}: ${error.message}`;
    state.cloudNoticeType = "error";
    renderHome();
  }
}

// Khôi phục hoặc kết thúc phiên Supabase trên thiết bị hiện tại.
async function signOutCloud() {
  if (state.cloudSession?.access_token && cloudConfigured) {
    try {
      await supabaseRequest("/auth/v1/logout", { method: "POST" }, true);
    } catch (error) {
      console.warn("Phiên cloud không thể kết thúc từ máy chủ:", error);
    }
  }
  storeCloudSession(null);
  state.cloudReady = false;
  state.cloudSnapshot = undefined;
  state.cloudConflict = null;
  state.cloudNotice = "Đã đăng xuất. Kho trên thiết bị này vẫn được giữ.";
  state.cloudNoticeType = "success";
  renderHome();
}

// Dùng kho cloud hoặc ghi đè kho cloud bằng kho thiết bị sau khi người dùng chọn rõ ràng.
async function resolveCloudConflict(action) {
  if (!state.cloudConflict) return;
  if (action === "load-cloud") {
    state.data = normalizeData(state.cloudConflict);
    saveData(false);
    state.cloudSnapshot = normalizeData(state.cloudConflict);
    state.cloudConflict = null;
    state.cloudNotice = "Đã thay kho thiết bị bằng kho dùng chung.";
    state.cloudNoticeType = "success";
    renderHome();
    return;
  }
  if (action === "upload-local") {
    if (!window.confirm("Thay kho dùng chung bằng kho đang lưu trên thiết bị này? Những mục chỉ có trên cloud sẽ không còn trong kho chung.")) return;
    state.cloudNotice = "Đang cập nhật kho dùng chung…";
    state.cloudNoticeType = "";
    renderHome();
    try {
      const localData = normalizeData(state.data);
      await writeCloudData(localData);
      state.cloudSnapshot = localData;
      state.cloudConflict = null;
      state.cloudNotice = "Đã cập nhật kho dùng chung bằng dữ liệu trên thiết bị.";
      state.cloudNoticeType = "success";
    } catch (error) {
      state.cloudNotice = `Không cập nhật được cloud: ${error.message}. Dữ liệu cục bộ vẫn còn.`;
      state.cloudNoticeType = "error";
    }
    renderHome();
  }
}

// Đồng bộ thủ công từ nút trên trang chính và giữ lỗi hiển thị cho người dùng.
async function syncCloudNow() {
  state.cloudNotice = "Đang đồng bộ kho dùng chung…";
  state.cloudNoticeType = "";
  renderHome();
  try {
    await syncCloudData();
  } catch (error) {
    state.cloudNotice = `Chưa đồng bộ được: ${error.message}. Dữ liệu trên thiết bị vẫn còn.`;
    state.cloudNoticeType = "warning";
    renderHome();
  }
}

// Tải kho khi ứng dụng mở nếu thiết bị đã có phiên đăng nhập.
async function initializeCloudSession() {
  if (!cloudConfigured || !state.cloudSession) return;
  try {
    await ensureCloudSession();
    await reconcileCloudData();
  } catch (error) {
    state.cloudNotice = `Phiên kho dùng chung đã hết hạn: ${error.message}. Hãy đăng nhập lại.`;
    state.cloudNoticeType = "warning";
    if (state.screen === "home") renderHome();
  }
}

// Mã hóa nội dung người dùng trước khi đưa vào HTML.
function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character]);
}

// Chọn ngẫu nhiên không lặp lại phần tử trong một lần lấy mẫu.
function randomSample(items, requestedCount) {
  const copy = [...items];
  const count = Math.min(requestedCount, copy.length);
  for (let index = 0; index < count; index += 1) {
    const swapIndex = index + Math.floor(Math.random() * (copy.length - index));
    [copy[index], copy[swapIndex]] = [copy[swapIndex], copy[index]];
  }
  return copy.slice(0, count);
}

// Tạo các đầu từ duy nhất để làm lựa chọn trắc nghiệm định nghĩa.
function getUniqueHeadwords() {
  const headwords = new Map();
  for (const item of state.data.words) {
    const key = wordKey(item.word);
    if (!headwords.has(key)) headwords.set(key, item.word);
  }
  return headwords;
}

// Trả về những kho thuộc phạm vi ôn đã chọn.
function kindsForScope(scope) {
  if (scope === "words") return ["word"];
  if (scope === "phrasals") return ["phrasal"];
  if (scope === "expressions") return ["collocation", "idiom"];
  if (scope === "both") return ["word", "phrasal"];
  return ["word", "phrasal", "collocation", "idiom"];
}

// Lấy bản ghi từ đúng các kho theo nội dung luyện tập đã chọn.
function recordsForKinds(kinds) {
  const collections = {
    word: state.data.words,
    phrasal: state.data.phrasal_verbs,
    collocation: state.data.collocations,
    idiom: state.data.idioms,
  };
  return kinds.flatMap((kind) => collections[kind].map((record) => [kind, record]));
}

// Chuẩn hóa câu hỏi, đồng thời giữ liên kết tới bản ghi để cộng đúng bộ đếm.
function makeReviewPool(scope, focus) {
  let kinds = kindsForScope(scope);
  if (focus === "connector") kinds = kinds.filter((kind) => kind === "phrasal");
  if (focus === "cloze") kinds = kinds.filter((kind) => kind === "collocation" || kind === "idiom");
  return recordsForKinds(kinds).map(([kind, record]) => {
    const answer = kind === "word" ? record.word
      : kind === "phrasal" ? record.phrasal_verb
        : focus === "cloze" ? record.word : record.phrase;
    const connectors = kind === "phrasal" ? record.connectors : [];
    return {
      kind,
      record,
      answer,
      // Câu connector hoặc điền khuyết che từ cần nhớ; dữ liệu gốc vẫn được giữ nguyên.
      prompt: focus === "connector" && kind === "phrasal" ? maskConnectors(answer, connectors)
        : focus === "cloze" ? maskHeadword(record.phrase, record.word) : answer,
      phrase: kind === "collocation" || kind === "idiom" ? record.phrase : "",
      word: kind === "collocation" || kind === "idiom" ? record.word : "",
      definition: record.definition,
      vietnamese_meaning: record.vietnamese_meaning ?? "",
      connectors,
    };
  });
}

// Mỗi lượt chỉ lấy một câu cho từng định nghĩa đã chuẩn hóa; bản ghi vẫn giữ bộ đếm riêng.
function uniqueDefinitionPool(pool) {
  const grouped = new Map();
  for (const item of pool) {
    const key = item.definition.normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase();
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(item);
  }
  // Nếu nhiều mục có cùng định nghĩa, chọn ngẫu nhiên một mục để giữ bộ đếm riêng.
  return [...grouped.values()].map((items) => randomSample(items, 1)[0]);
}

// Đếm số định nghĩa khác nhau để giao diện báo đúng số câu có thể lấy.
function countUniqueDefinitions(pool) {
  return new Set(pool.map((item) =>
    item.definition.normalize("NFC").trim().replace(/\s+/g, " ").toLocaleLowerCase()
  )).size;
}

// Tạo đúng một thẻ connector cho mỗi phrasal verb; giá trị trùng vẫn là các thẻ riêng.
function makeConnectorItems(phrasalItems) {
  const connectors = phrasalItems.map((item, index) => ({
    id: `connector-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
    connector: randomSample(item.connectors, 1)[0],
  }));
  // Trộn ở lúc tạo danh sách, không trộn lại mỗi khi chỉ chọn một thẻ.
  return randomSample(connectors, connectors.length);
}

// Hiện nút cài nhanh nếu Chrome cung cấp lời nhắc; nếu chưa, giải thích cách cài thủ công.
function installHelpHtml() {
  if (window.matchMedia("(display-mode: standalone)").matches) return "";
  if (deferredInstallPrompt) {
    return `<section class="card install-card">
      <strong>Cài ứng dụng lên điện thoại</strong>
      <p class="subtitle">Thêm biểu tượng vào màn hình chính để mở như một ứng dụng.</p>
      <button class="button button-primary" data-action="install" type="button">Cài ứng dụng</button>
    </section>`;
  }
  return `<p class="hint install-hint">Để cài ứng dụng: mở trang này bằng Chrome từ một địa chỉ HTTPS, sau đó chọn menu ⋮ → <strong>Cài đặt ứng dụng</strong> hoặc <strong>Thêm vào màn hình chính</strong>.</p>`;
}

function pageHeading(eyebrow, title, subtitle) {
  return `<div class="page-heading">
    <div class="eyebrow">${escapeHtml(eyebrow)}</div>
    <h1>${escapeHtml(title)}</h1>
    <p class="subtitle">${escapeHtml(subtitle)}</p>
  </div>`;
}

function noticeHtml() {
  if (!state.notice) return "";
  return `<div class="notice ${escapeHtml(state.noticeType)}" role="status">${escapeHtml(state.notice)}</div>`;
}

// Hiện trạng thái đăng nhập và các lựa chọn đồng bộ kho dùng chung.
function cloudPanelHtml() {
  const cloudNotice = state.cloudNotice
    ? `<div class="notice ${escapeHtml(state.cloudNoticeType)}" role="status">${escapeHtml(state.cloudNotice)}</div>`
    : "";
  if (!cloudConfigured) {
    return `<section class="card cloud-card">
      <div class="eyebrow">KHO DÙNG CHUNG</div>
      <strong>Chưa kết nối dịch vụ lưu trữ trực tuyến</strong>
      <p class="subtitle">Ứng dụng hiện vẫn lưu trên thiết bị. Xem README.md để tạo kho Supabase, nhập cấu hình vào cloud-config.js và bật đồng bộ giữa máy tính với điện thoại.</p>
      <p class="cloud-safety">Chỉ dùng khóa anon/publishable trong cấu hình trình duyệt; không dùng service_role.</p>
    </section>`;
  }
  if (state.cloudSession?.user) {
    const conflict = state.cloudConflict
      ? `<div class="cloud-conflict">
          <strong>Chọn kho muốn tiếp tục dùng</strong>
          <p class="subtitle">Hai thiết bị có dữ liệu khác nhau. Việc chọn một bên sẽ thay kho của bên còn lại.</p>
          <div class="button-row">
            <button class="button button-primary" data-action="load-cloud" type="button">Dùng kho dùng chung</button>
            <button class="button button-quiet" data-action="upload-local" type="button">Dùng kho thiết bị này</button>
          </div>
        </div>`
      : "";
    return `<section class="card cloud-card">
      <div class="eyebrow">KHO DÙNG CHUNG</div>
      <strong>Đã đăng nhập</strong>
      <p class="subtitle cloud-email">${escapeHtml(state.cloudSession.user.email ?? "Tài khoản Supabase")}</p>
      ${cloudNotice}
      ${conflict}
      <div class="button-row cloud-actions">
        ${!state.cloudConflict ? '<button class="button button-quiet" data-action="sync-cloud" type="button">Đồng bộ ngay</button>' : ""}
        <button class="button button-quiet" data-action="cloud-logout" type="button">Đăng xuất thiết bị này</button>
      </div>
      <p class="cloud-safety">Dùng cùng tài khoản trên các thiết bị của bạn. Khi ngoại tuyến, thay đổi vẫn lưu trên thiết bị và sẽ đồng bộ khi có mạng.</p>
    </section>`;
  }
  return `<section class="card cloud-card">
    <div class="eyebrow">KHO DÙNG CHUNG</div>
    <h2>Đăng nhập để đồng bộ</h2>
    <p class="subtitle">Tạo một tài khoản riêng rồi đăng nhập bằng cùng tài khoản trên máy tính và điện thoại.</p>
    ${cloudNotice}
    <form id="cloud-login-form" class="cloud-form" autocomplete="on">
      <div class="field"><label for="cloud-login-email">Email</label>
        <input class="text-input" id="cloud-login-email" name="email" type="email" required autocomplete="username" inputmode="email"></div>
      <div class="field"><label for="cloud-login-password">Mật khẩu</label>
        <input class="text-input" id="cloud-login-password" name="password" type="password" required autocomplete="current-password"></div>
      <button class="button button-primary" type="submit">Đăng nhập và đồng bộ</button>
    </form>
    <details class="cloud-signup">
      <summary>Tạo tài khoản mới</summary>
      <form id="cloud-signup-form" class="cloud-form" autocomplete="on">
        <div class="field"><label for="cloud-signup-email">Email</label>
          <input class="text-input" id="cloud-signup-email" name="email" type="email" required autocomplete="username" inputmode="email"></div>
        <div class="field"><label for="cloud-signup-password">Mật khẩu</label>
          <input class="text-input" id="cloud-signup-password" name="password" type="password" required minlength="6" autocomplete="new-password"></div>
        <button class="button button-quiet" type="submit">Tạo tài khoản</button>
      </form>
    </details>
    <p class="cloud-safety">Mật khẩu không được lưu trong ứng dụng. Hãy giữ thông tin đăng nhập riêng tư và đăng xuất nếu dùng thiết bị chung.</p>
  </section>`;
}

// Vẽ trang chính; số mục ôn bao gồm từ, phrasal verbs, collocations và idioms.
function renderHome() {
  const uniqueWords = getUniqueHeadwords().size;
  const wordDefinitions = state.data.words.length;
  const phrasalCount = state.data.phrasal_verbs.length;
  const collocationCount = state.data.collocations.length;
  const idiomCount = state.data.idioms.length;
  const totalEntries = wordDefinitions + phrasalCount + collocationCount + idiomCount;
  const reviewDisabled = totalEntries < 2 ? "disabled" : "";
  appRoot.innerHTML = `
    <section class="home-hero">
      ${pageHeading("SỔ TAY CÁ NHÂN", "Từ mới, nhớ lâu hơn.", "Lưu từ, phrasal verbs, collocations và idioms; ôn các nghĩa riêng trên mọi thiết bị.")}
      <div class="hero-decoration" aria-hidden="true">Aa</div>
    </section>
    ${installHelpHtml()}
    ${cloudPanelHtml()}
    <section class="card stats-card" aria-label="Thống kê kho từ">
      <div class="stats-total"><div class="stats-number">${totalEntries}</div><div class="stats-caption">mục đang lưu</div></div>
      <div class="stats-breakdown">
        <span><strong>${uniqueWords}</strong> từ</span><span><strong>${wordDefinitions}</strong> định nghĩa</span>
        <span><strong>${phrasalCount}</strong> phrasal verbs</span><span><strong>${collocationCount}</strong> collocations</span><span><strong>${idiomCount}</strong> idioms</span>
      </div>
      <div class="stats-pill">${state.cloudSession && state.cloudReady && !state.cloudConflict ? "Đã đồng bộ" : "Lưu trên thiết bị"}</div>
    </section>
    ${noticeHtml()}
    <section class="home-actions" aria-label="Chức năng chính">
      <button class="button action-feature" data-action="review-setup" type="button" ${reviewDisabled}>
        <span class="action-icon">✦</span><span class="action-copy"><strong>Bắt đầu ôn</strong><small>${totalEntries < 2 ? "Cần ít nhất 2 mục đã lưu" : "Chọn kiểu ôn và số câu phù hợp"}</small></span><span class="action-arrow">→</span>
      </button>
      <div class="action-grid">
        <button class="button action-tile" data-action="add-screen" type="button"><span class="action-icon">＋</span><span class="action-copy"><strong>Thêm từ</strong><small>Ghi nghĩa và các cụm liên quan</small></span></button>
        <button class="button action-tile" data-action="add-phrasal-screen" type="button"><span class="action-icon">↗</span><span class="action-copy"><strong>Thêm phrasal verb</strong><small>Ghi cụm và từ nối</small></span></button>
        <button class="button action-tile" data-action="manage" type="button"><span class="action-icon">▤</span><span class="action-copy"><strong>Quản lý kho</strong><small>Sửa hoặc xóa mục đã lưu</small></span></button>
      </div>
    </section>
    <section class="card settings-summary">
      <div><div class="eyebrow">THIẾT LẬP ÔN</div><strong>${state.data.settings.review_count} câu mỗi lượt</strong><p class="subtitle">Bộ đếm và ngưỡng xóa được lưu riêng cho từng mục nghĩa hoặc cụm.</p></div>
      <details class="backup-tools">
        <summary>Sao lưu / chuyển kho</summary>
        <div class="button-row backup-actions"><button class="button button-quiet" data-action="export" type="button">Xuất JSON</button><button class="button button-quiet" data-action="import" type="button">Nhập JSON</button></div>
      </details>
    </section>
    <details class="transfer-guide">
      <summary>Cách chuyển kho từ từ máy tính sang điện thoại</summary>
      <ol>
        <li>Trên máy tính, tìm file <strong>vocabulary.json</strong> trong thư mục bản Python. Đóng ứng dụng trước khi sao chép.</li>
        <li>Chép file sang điện thoại, chẳng hạn vào thư mục <strong>Download/Tải xuống</strong>, bằng cáp USB hoặc dịch vụ lưu trữ đám mây.</li>
        <li>Mở bản Android, bấm <strong>Nhập kho từ</strong>, chọn file JSON rồi xác nhận. File từ web có thể gồm từ vựng, phrasal verbs, collocations và idioms.</li>
      </ol>
      <p>Muốn giữ kho đang có trên điện thoại, hãy bấm <strong>Xuất kho từ</strong> để sao lưu trước.</p>
    </details>`;
}

// Tạo khung nhập một collocation hoặc idiom có định nghĩa và bộ đếm riêng.
function relatedEntryEditorHtml(kind, index) {
  const label = kind === "collocation" ? "Collocation" : "Idiom";
  const fieldName = kind === "collocation" ? "collocation" : "idiom";
  const example = kind === "collocation" ? "make a decision" : "break the ice";
  const id = `${kind}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return `<div class="related-entry" data-related-entry="${kind}">
    <div class="related-entry-heading"><strong>${label} ${index}</strong>
      <button class="button button-quiet related-remove" data-action="remove-related" type="button">Gỡ mục</button></div>
    <div class="field"><label for="${id}-phrase">${label} có chứa từ gốc</label>
      <input class="text-input related-phrase" id="${id}-phrase" name="${fieldName}_phrase" type="text" required maxlength="180" placeholder="Ví dụ: ${example}"></div>
    <div class="field"><label for="${id}-definition">Định nghĩa</label>
      <textarea class="text-area text-area-compact related-definition" id="${id}-definition" name="${fieldName}_definition" required maxlength="1500" placeholder="Giải thích nghĩa của cụm này..."></textarea></div>
    <div class="field"><label for="${id}-target">Số lần đúng để tự xóa mục này</label>
      <input class="number-input related-target" id="${id}-target" name="${fieldName}_delete_after" type="number" min="1" max="10000" step="1" value="3" required inputmode="numeric"></div>
  </div>`;
}

// Thêm một dòng nhập liên quan vào biểu mẫu từ vựng hiện tại.
function appendRelatedEntry(kind) {
  const list = document.querySelector(`[data-related-list="${kind}"]`);
  if (!list) return;
  list.insertAdjacentHTML("beforeend", relatedEntryEditorHtml(kind, list.children.length + 1));
}

// Đọc và kiểm tra collocations/idioms trước khi lưu cùng từ gốc.
function collectRelatedEntries(form, kind, headword) {
  const rows = [...form.querySelectorAll(`[data-related-entry="${kind}"]`)];
  const entries = [];
  for (const row of rows) {
    const phrase = row.querySelector(".related-phrase").value.trim();
    const definition = row.querySelector(".related-definition").value.trim();
    const delete_after = positiveInteger(row.querySelector(".related-target").value, 0);
    if (!phrase || !definition || !delete_after || delete_after > 10000) {
      return { valid: false, entries: [], error: "Kiểm tra cụm, định nghĩa và ngưỡng tự xóa (1–10000)." };
    }
    if (!containsWholeTerm(phrase, headword)) {
      const label = kind === "collocation" ? "Collocation" : "Idiom";
      return { valid: false, entries: [], error: `${label} “${phrase}” cần có chứa từ “${withoutPartOfSpeech(headword)}” để tạo câu điền khuyết.` };
    }
    entries.push({ word: headword, phrase, definition, correct_count: 0, delete_after });
  }
  return { valid: true, entries, error: "" };
}

// Màn hình nhập từ gốc cùng các collocation và idiom tùy chọn.
function renderAddScreen() {
  appRoot.innerHTML = `
    ${pageHeading("THÊM TỪ VỰNG", "Ghi một nghĩa mới", "Mỗi định nghĩa có bộ đếm và ngưỡng xóa riêng.")}
    ${noticeHtml()}
    <form class="card data-form" id="add-form" autocomplete="off">
      <div class="field"><label for="new-word">Từ tiếng Anh</label>
        <input class="text-input" id="new-word" name="word" type="text" required maxlength="100" autocapitalize="none" spellcheck="false" placeholder="Ví dụ: Run">
        <small id="duplicate-hint">Bạn có thể lưu cùng một từ với nhiều định nghĩa.</small></div>
      <div class="field"><label for="new-definition">Định nghĩa</label>
        <textarea class="text-area" id="new-definition" name="definition" required maxlength="1500" placeholder="Ghi nghĩa tiếng Việt hoặc tiếng Anh..."></textarea></div>
      <div class="field"><label for="new-vietnamese-meaning">Nghĩa tiếng Việt <span class="optional-label">Không bắt buộc</span></label>
        <textarea class="text-area text-area-compact" id="new-vietnamese-meaning" name="vietnamese_meaning" maxlength="1000" placeholder="Ví dụ: nghĩa vụ; điều bắt buộc phải làm..."></textarea>
        <small>Mỗi định nghĩa có thể có nghĩa tiếng Việt riêng. Bỏ trống nếu chưa cần.</small></div>
      <div class="field"><label for="new-target">Số lần đúng để tự xóa định nghĩa này</label>
        <input class="number-input" id="new-target" name="delete_after" type="number" min="1" max="10000" step="1" value="3" required inputmode="numeric">
        <small>Thiết lập này áp dụng riêng cho định nghĩa vừa lưu.</small></div>
      <section class="related-editor" aria-labelledby="related-editor-title">
        <div class="related-editor-title"><strong id="related-editor-title">Cụm từ có chứa từ này</strong>
          <p class="subtitle">Mỗi collocation hoặc idiom có định nghĩa và bộ đếm riêng. Có thể bỏ qua nếu chưa cần.</p></div>
        <div class="related-editor-group"><div class="related-group-heading"><strong>Collocations</strong>
          <button class="button button-quiet" data-action="add-related" data-kind="collocation" type="button">＋ Thêm collocation</button></div>
          <div class="related-entry-list" data-related-list="collocation"></div></div>
        <div class="related-editor-group"><div class="related-group-heading"><strong>Idioms</strong>
          <button class="button button-quiet" data-action="add-related" data-kind="idiom" type="button">＋ Thêm idiom</button></div>
          <div class="related-entry-list" data-related-list="idiom"></div></div>
      </section>
      <div class="form-actions"><button class="button button-quiet" data-action="home" type="button">Hủy</button>
        <button class="button button-primary" type="submit">Lưu định nghĩa</button></div>
    </form>`;
}

// Màn hình nhập phrasal verb, định nghĩa, các connector được chấp nhận và ngưỡng xóa riêng.
function renderAddPhrasalScreen() {
  appRoot.innerHTML = `
    ${pageHeading("THÊM PHRASAL VERB", "Ghi một cụm mới", "Nhập một hoặc nhiều từ nối, phân cách bằng dấu phẩy.")}
    ${noticeHtml()}
    <form class="card data-form" id="add-phrasal-form" autocomplete="off">
      <div class="field"><label for="new-phrasal">Phrasal verb</label>
        <input class="text-input" id="new-phrasal" name="phrasal_verb" type="text" required maxlength="150" autocapitalize="none" spellcheck="false" placeholder="Ví dụ: look forward">
        <small>Có thể lưu trùng cụm nếu đó là một định nghĩa khác.</small></div>
      <div class="field"><label for="new-phrasal-definition">Định nghĩa</label>
        <textarea class="text-area" id="new-phrasal-definition" name="definition" required maxlength="1500" placeholder="Ví dụ: mong chờ điều gì..."></textarea></div>
      <div class="field"><label for="new-phrasal-vietnamese-meaning">Nghĩa tiếng Việt <span class="optional-label">Không bắt buộc</span></label>
        <textarea class="text-area text-area-compact" id="new-phrasal-vietnamese-meaning" name="vietnamese_meaning" maxlength="1000" placeholder="Ghi nghĩa tiếng Việt cho cụm này..."></textarea></div>
      <div class="field"><label for="new-connectors">Từ nối đi kèm</label>
        <input class="text-input" id="new-connectors" name="connectors" type="text" required maxlength="300" autocapitalize="none" spellcheck="false" placeholder="Ví dụ: to, on">
        <small>Nếu có nhiều từ nối, nhập tất cả và ngăn cách bằng dấu phẩy. Từ nối được so sánh không phân biệt hoa/thường.</small></div>
      <div class="field"><label for="new-phrasal-target">Số lần đúng để tự xóa mục này</label>
        <input class="number-input" id="new-phrasal-target" name="delete_after" type="number" min="1" max="10000" step="1" value="3" required inputmode="numeric"></div>
      <div class="form-actions"><button class="button button-quiet" data-action="home" type="button">Hủy</button>
        <button class="button button-primary" type="submit">Lưu phrasal verb</button></div>
    </form>`;
}

// Chọn kho tương ứng cho trang quản lý và thao tác sửa/xóa theo chỉ số bản ghi.
function entryCollection(kind) {
  return ({
    word: state.data.words,
    phrasal: state.data.phrasal_verbs,
    collocation: state.data.collocations,
    idiom: state.data.idioms,
  })[kind] ?? [];
}

// Tạo thẻ quản lý riêng cho từng từ, phrasal verb, collocation và idiom.
function entryCardHtml(kind, entry, index) {
  const isExpression = kind === "collocation" || kind === "idiom";
  const title = kind === "word" ? entry.word : kind === "phrasal" ? entry.phrasal_verb : entry.phrase;
  const kindLabel = kind === "word" ? "TỪ VỰNG" : kind === "phrasal" ? "PHRASAL VERB"
    : kind === "idiom" ? "IDIOM" : "COLLOCATION";
  const searchableText = [title, entry.word, entry.vietnamese_meaning, entry.definition, ...(entry.connectors ?? [])].join(" ");
  const connectors = kind === "phrasal" ? `<div class="entry-connectors"><span>Từ nối</span><strong>${escapeHtml(entry.connectors.join(", "))}</strong></div>` : "";
  const sourceWord = isExpression ? `<div class="entry-source-word"><span>Từ gốc</span><strong>${escapeHtml(entry.word)}</strong></div>` : "";
  const vietnamese = isExpression ? "" : entry.vietnamese_meaning
    ? `<div class="entry-translation"><span>Nghĩa tiếng Việt</span><strong>${escapeHtml(entry.vietnamese_meaning)}</strong></div>`
    : `<div class="entry-translation entry-translation-empty">Chưa nhập nghĩa tiếng Việt</div>`;
  return `<article class="entry-card" data-search="${escapeHtml(searchableText)}">
    <div class="entry-topline"><span class="entry-kind">${kindLabel}</span><span class="entry-progress">${entry.correct_count}/${entry.delete_after} lần đúng</span></div>
    <h3>${escapeHtml(title)}</h3>
    ${sourceWord}
    ${vietnamese}
    <div class="entry-definition"><span>Định nghĩa</span><p>${escapeHtml(entry.definition)}</p></div>
    ${connectors}
    <div class="entry-actions"><button class="button button-quiet" data-action="edit-entry" data-kind="${kind}" data-index="${index}" type="button">Chỉnh sửa</button>
      <button class="button button-danger" data-action="delete-entry" data-kind="${kind}" data-index="${index}" type="button">Xóa</button></div>
  </article>`;
}

// Hiện bốn kho; từng mục có nút sửa/xóa riêng.
function renderManageScreen() {
  const wordCards = state.data.words.map((entry, index) => entryCardHtml("word", entry, index)).join("");
  const phrasalCards = state.data.phrasal_verbs.map((entry, index) => entryCardHtml("phrasal", entry, index)).join("");
  const collocationCards = state.data.collocations.map((entry, index) => entryCardHtml("collocation", entry, index)).join("");
  const idiomCards = state.data.idioms.map((entry, index) => entryCardHtml("idiom", entry, index)).join("");
  const totalEntries = state.data.words.length + state.data.phrasal_verbs.length + state.data.collocations.length + state.data.idioms.length;
  appRoot.innerHTML = `
    ${pageHeading("QUẢN LÝ KHO", "Các mục đã lưu", "Chỉnh sửa nghĩa, định nghĩa, từ nối hoặc xóa riêng từng mục.")}
    ${noticeHtml()}
    <div class="manage-toolbar">
      <input class="text-input manage-search" id="manage-search" type="search" placeholder="Tìm từ, nghĩa hoặc định nghĩa..." aria-label="Tìm trong kho">
      <span id="manage-count">${totalEntries} mục</span>
      <button class="button button-quiet" data-action="home" type="button">Trang chính</button></div>
    <p id="manage-no-results" class="empty-state" hidden>Không tìm thấy mục phù hợp.</p>
    <section class="entry-section" data-entry-section><div class="section-heading"><h2>Từ vựng</h2><button class="button button-quiet" data-action="add-screen" type="button">＋ Thêm từ</button></div>
      ${wordCards ? `<div class="entry-list">${wordCards}</div>` : '<p class="empty-state">Chưa có từ vựng nào.</p>'}</section>
    <section class="entry-section" data-entry-section><div class="section-heading"><h2>Phrasal verbs</h2><button class="button button-quiet" data-action="add-phrasal-screen" type="button">＋ Thêm cụm</button></div>
      ${phrasalCards ? `<div class="entry-list">${phrasalCards}</div>` : '<p class="empty-state">Chưa có phrasal verb nào.</p>'}</section>
    <section class="entry-section" data-entry-section><div class="section-heading"><h2>Collocations</h2></div>
      ${collocationCards ? `<div class="entry-list">${collocationCards}</div>` : '<p class="empty-state">Chưa có collocation nào.</p>'}</section>
    <section class="entry-section" data-entry-section><div class="section-heading"><h2>Idioms</h2></div>
      ${idiomCards ? `<div class="entry-list">${idiomCards}</div>` : '<p class="empty-state">Chưa có idiom nào.</p>'}</section>`;
}

// Điền bản ghi đang chọn vào form; chỉ đổi trường đã nhập, giữ nguyên bộ đếm của nó.
function renderEditScreen() {
  const { kind, index } = state.editing ?? {};
  const entry = entryCollection(kind)?.[index];
  if (!entry) {
    state.screen = "manage";
    renderManageScreen();
    return;
  }
  const isWord = kind === "word";
  const isPhrasal = kind === "phrasal";
  const isExpression = kind === "collocation" || kind === "idiom";
  const title = isWord ? entry.word : isPhrasal ? entry.phrasal_verb : entry.phrase;
  const termLabel = isWord ? "Từ tiếng Anh" : isPhrasal ? "Phrasal verb" : kind === "idiom" ? "Idiom" : "Collocation";
  appRoot.innerHTML = `
    ${pageHeading("CHỈNH SỬA", `Sửa “${escapeHtml(title)}”`, "Bộ đếm đúng hiện tại sẽ được giữ nguyên.")}
    ${noticeHtml()}
    <form class="card data-form" id="edit-form" autocomplete="off">
      <div class="field"><label for="edit-term">${termLabel}</label>
        <input class="text-input" id="edit-term" name="term" type="text" required maxlength="${isExpression ? 180 : 150}" autocapitalize="none" spellcheck="false" value="${escapeHtml(title)}"></div>
      ${isExpression ? `<div class="field"><label for="edit-headword">Từ vựng gốc</label>
        <input class="text-input" id="edit-headword" name="headword" type="text" required maxlength="100" autocapitalize="none" spellcheck="false" value="${escapeHtml(entry.word)}">
        <small>${termLabel} cần chứa từ gốc để tạo được câu điền khuyết.</small></div>` : ""}
      <div class="field"><label for="edit-definition">Định nghĩa</label>
        <textarea class="text-area" id="edit-definition" name="definition" required maxlength="1500">${escapeHtml(entry.definition)}</textarea></div>
      ${isExpression ? "" : `<div class="field"><label for="edit-vietnamese-meaning">Nghĩa tiếng Việt <span class="optional-label">Không bắt buộc</span></label>
        <textarea class="text-area text-area-compact" id="edit-vietnamese-meaning" name="vietnamese_meaning" maxlength="1000">${escapeHtml(entry.vietnamese_meaning ?? "")}</textarea></div>`}
      ${isPhrasal ? `<div class="field"><label for="edit-connectors">Từ nối đi kèm</label>
        <input class="text-input" id="edit-connectors" name="connectors" type="text" required maxlength="300" value="${escapeHtml(entry.connectors.join(", "))}"></div>` : ""}
      <div class="field"><label>Số lần đúng hiện tại</label><div class="readonly-value">${entry.correct_count}</div></div>
      <div class="field"><label for="edit-delete-after">Ngưỡng tự xóa</label>
        <input class="number-input" id="edit-delete-after" name="delete_after" type="number" min="1" max="10000" step="1" required value="${entry.delete_after}" inputmode="numeric"></div>
      <div class="form-actions"><button class="button button-quiet" data-action="manage" type="button">Hủy</button>
        <button class="button button-primary" type="submit">Lưu thay đổi</button></div>
    </form>`;
}

// Đếm nhãn khác nhau theo phạm vi hiện tại để quyết định điều kiện trắc nghiệm.
function getChoiceLabels(pool, focus) {
  const labels = new Map();
  for (const item of pool) {
    const candidates = focus === "connector" ? item.connectors : [item.answer];
    for (const candidate of candidates) {
      const key = wordKey(candidate);
      if (!labels.has(key)) labels.set(key, candidate);
    }
  }
  return labels;
}

// Màn hình chọn phạm vi, nội dung, số câu và một trong ba dạng ôn.
function renderReviewSetup() {
  const scope = state.setupScope ?? state.data.settings.review_scope;
  const kinds = kindsForScope(scope);
  const focusChoices = [{ value: "definition", label: "Định nghĩa" }];
  if (kinds.includes("phrasal")) focusChoices.push({ value: "connector", label: "Từ nối của phrasal verbs" });
  if (kinds.includes("collocation") || kinds.includes("idiom")) {
    focusChoices.push({ value: "cloze", label: "Điền khuyết collocations / idioms" });
  }
  const requestedFocus = state.setupFocus ?? state.data.settings.review_focus;
  const focus = focusChoices.some((option) => option.value === requestedFocus) ? requestedFocus : "definition";
  const pool = makeReviewPool(scope, focus);
  const availableQuestionCount = focus === "connector" ? pool.length : countUniqueDefinitions(pool);
  const labels = getChoiceLabels(pool, focus);
  const choiceDisabled = labels.size < 4 ? "disabled" : "";
  const scopeOption = (value, label) => `<option value="${value}" ${scope === value ? "selected" : ""}>${label}</option>`;
  const focusOption = (value, label) => `<option value="${value}" ${focus === value ? "selected" : ""}>${label}</option>`;
  const focusDisabled = focusChoices.length === 1 ? "disabled" : "";
  const countForKind = { word: state.data.words.length, phrasal: state.data.phrasal_verbs.length,
    collocation: state.data.collocations.length, idiom: state.data.idioms.length };
  const scopeDescription = kinds.map((kind) => `${countForKind[kind]} ${kind === "word" ? "định nghĩa từ vựng"
    : kind === "phrasal" ? "phrasal verbs" : kind === "collocation" ? "collocations" : "idioms"}`).join(" · ");
  const focusDescription = focus === "connector"
    ? `Ôn từ nối chỉ lấy phrasal verbs (${state.data.phrasal_verbs.length} mục). Một connector có thể nối với nhiều cụm.`
    : focus === "cloze"
      ? "Câu hỏi che từ gốc trong collocation hoặc idiom; nhập từ đó để hoàn thành cụm."
      : "Ôn định nghĩa sẽ lấy các mục trong phạm vi đã chọn.";
  appRoot.innerHTML = `
    ${pageHeading("CHỌN CÁCH ÔN", "Bắt đầu một lượt ngắn", "Chọn kho muốn ôn, sau đó chọn nội dung và cách luyện.")}
    ${noticeHtml()}
    <section class="card setup-card">
      <div class="field" style="margin-top:0"><label for="review-scope">Phạm vi ôn</label>
        <select class="text-input" id="review-scope">${scopeOption("words", "Từ vựng riêng")}${scopeOption("phrasals", "Phrasal verbs riêng")}${scopeOption("expressions", "Collocations và idioms")}${scopeOption("both", "Từ vựng và phrasal verbs")}${scopeOption("all", "Toàn bộ kho")}</select>
        <small>${escapeHtml(scopeDescription)}.</small></div>
      <div class="field"><label for="review-focus">Nội dung luyện tập</label>
        <select class="text-input" id="review-focus" ${focusDisabled}>${focusChoices.map((option) => focusOption(option.value, option.label)).join("")}</select>
        <small>${escapeHtml(focusDescription)}</small></div>
      <div class="field"><label for="review-count">Số mục hoặc câu hỏi muốn ôn</label>
        <input class="number-input" id="review-count" type="number" min="1" max="1000" step="1" inputmode="numeric" value="${state.data.settings.review_count}">
        <small>${availableQuestionCount} ${focus === "connector" ? "mục từ nối" : "định nghĩa riêng"} trong phạm vi nội dung đã chọn. Nếu số yêu cầu lớn hơn, ứng dụng lấy toàn bộ mục.</small></div>
      <div class="review-mode-heading"><div class="eyebrow">CÁCH LUYỆN</div><h2>Chọn một kiểu ôn</h2></div>
      <div class="review-mode-grid ${focus === "cloze" ? "single-mode-grid" : ""}">
        ${focus === "cloze" ? "" : `<button class="button review-mode-button" data-action="start-review" data-mode="match" type="button"><span class="mode-icon">↔</span><span><strong>Nối cặp</strong><small>${focus === "connector" ? "Ghép cụm với từ nối" : "Ghép mục với định nghĩa"}</small></span></button>`}
        <button class="button review-mode-button" data-action="start-review" data-mode="type" type="button"><span class="mode-icon">⌨</span><span><strong>${focus === "cloze" ? "Điền khuyết" : "Tự nhập đáp án"}</strong><small>${focus === "connector" ? "Nhớ và điền từ nối" : focus === "cloze" ? "Điền từ gốc vào collocation / idiom" : "Đọc nghĩa rồi nhập từ"}</small></span></button>
        ${focus === "cloze" ? "" : `<button class="button review-mode-button" data-action="start-review" data-mode="choice" type="button" ${choiceDisabled}><span class="mode-icon">A</span><span><strong>Trắc nghiệm</strong><small>Bốn lựa chọn khác nhau</small></span></button>`}
      </div>
      ${pool.length < 2 ? '<p class="hint">Phạm vi này cần ít nhất 2 mục để bắt đầu ôn.</p>' : ''}
      ${focus !== "cloze" && labels.size < 4 ? `<p class="hint">${focus === "connector" ? "Trắc nghiệm từ nối cần ít nhất 4 connector khác nhau trong kho phrasal verbs." : "Trắc nghiệm cần ít nhất 4 đáp án khác nhau trong phạm vi đã chọn."}</p>` : ''}
      <button class="button button-quiet" data-action="home" type="button">Quay lại trang chính</button>
    </section>`;
}

// Tạo thẻ tiến độ dùng chung cho cả ba dạng ôn.
function progressHtml(review, remaining) {
  const completed = review.total - remaining;
  const percent = review.total ? Math.round((completed / review.total) * 100) : 0;
  return `<div class="progress-line"><span>${completed}/${review.total}</span><div class="progress-track"><div class="progress-fill" style="width:${percent}%"></div></div><span>${remaining} còn lại</span></div>`;
}

// Hiện hai cột; connector phía bên phải có thể được dùng cho nhiều phrasal verbs.
function renderMatchQuestion() {
  const review = state.review;
  // Dùng thứ tự đã xáo lúc bắt đầu lượt để lựa chọn không nhảy vị trí khi render lại.
  const left = review.leftItems;
  const right = review.rightItems;
  const answerLabel = (row) => review.focus === "connector" ? row.connector : row.definition;
  const leftHtml = left.map((row) => `
    <button class="button match-option ${review.selectedLeftId === row.id ? "selected" : ""}"
      data-action="select-left" data-id="${escapeHtml(row.id)}" type="button">${review.focus === "connector" ? phrasalPromptHtml(row) : escapeHtml(row.answer)}</button>`).join("");
  const rightHtml = right.map((row) => `
    <button class="button match-option ${review.selectedRightId === row.id ? "selected" : ""}"
      data-action="select-right" data-id="${escapeHtml(row.id)}" type="button">${escapeHtml(answerLabel(row))}</button>`).join("");
  const leftTitle = review.focus === "connector" ? "PHRASAL VERB" : "MỤC TỪ / CỤM TỪ";
  const rightTitle = review.focus === "connector" ? "TỪ NỐI" : "ĐỊNH NGHĨA";
  const heading = review.focus === "connector" ? "Nối phrasal verb với từ nối" : "Nối mục với định nghĩa";
  const subtitle = review.focus === "connector"
    ? "Mỗi từ nối có thể ghép với nhiều phrasal verbs."
    : "Nếu trùng từ/cụm, có thể nối với bất kỳ định nghĩa nào của từ/cụm đó.";
  return `
    ${pageHeading("ÔN NỐI CẶP", heading, subtitle)}
    ${progressHtml(review, review.leftItems.length)}
    ${review.note ? `<div class="notice">${escapeHtml(review.note)}</div>` : ""}
    ${matchFeedbackHtml(review)}
    <div class="match-grid"><section class="match-column"><div class="column-title">${leftTitle}</div>${leftHtml}</section>
      <section class="match-column"><div class="column-title">${rightTitle}</div>${rightHtml}</section></div>
    <button class="button button-quiet" data-action="home" type="button" style="margin-top:14px">Kết thúc lượt ôn</button>`;
}

// Dựng cụm connector đã che và thêm nghĩa nếu phần động từ bị lặp trong lượt này.
function phrasalPromptHtml(item) {
  const definition = item.promptDefinition
    ? "<small style='display:block;margin-top:5px'>Nghĩa: " + escapeHtml(item.promptDefinition) + "</small>"
    : "";
  return "<span>" + escapeHtml(item.prompt) + "</span>" + definition;
}

// Trả nhãn loại mục để đáp án và ô nhập gọi đúng tên từ hoặc cụm.
function reviewTermLabel(kind) {
  if (kind === "word") return "Từ vựng";
  if (kind === "phrasal") return "Phrasal verb";
  return kind === "idiom" ? "Idiom" : "Collocation";
}

// Thẻ câu hỏi thay tiêu đề tùy theo ôn định nghĩa hay ôn connector.
function reviewPromptCard(item, focus) {
  const isConnector = focus === "connector";
  if (focus === "cloze") {
    const label = item.kind === "idiom" ? "IDIOM ĐIỀN KHUYẾT" : "COLLOCATION ĐIỀN KHUYẾT";
    return `<section class="card review-card cloze-review-card"><div class="definition-label">${label}</div>
      <p class="definition-text">${escapeHtml(item.prompt)}</p>
      <p class="cloze-definition"><strong>Định nghĩa</strong><span>${escapeHtml(item.definition)}</span></p></section>`;
  }
  return `<section class="card review-card"><div class="definition-label">${isConnector ? "PHRASAL VERB" : "ĐỊNH NGHĨA"}</div>
    <p class="definition-text">${isConnector ? phrasalPromptHtml(item) : escapeHtml(item.definition)}</p></section>`;
}

// Dùng chung cách xếp đáp án: từ, nghĩa tiếng Việt (nếu có), rồi đến định nghĩa.
function answerDetailsHtml(question, focus) {
  const translation = question.vietnamese_meaning
    ? `<div class="answer-line answer-translation"><strong>Nghĩa tiếng Việt</strong><span>${escapeHtml(question.vietnamese_meaning)}</span></div>`
    : "";
  const definition = `<div class="answer-line"><strong>Định nghĩa</strong><span>${escapeHtml(question.definition)}</span></div>`;
  if (focus === "connector") {
    return `<div class="answer-line"><strong>Phrasal verb</strong><span>${escapeHtml(question.answer)}</span></div>
      <div class="answer-line"><strong>Từ nối đúng</strong><span>${escapeHtml(question.connectors.join(", "))}</span></div>
      ${translation}${definition}`;
  }
  if (focus === "cloze") {
    const label = question.kind === "idiom" ? "Idiom hoàn chỉnh" : "Collocation hoàn chỉnh";
    return `<div class="answer-line"><strong>Từ cần điền</strong><span>${escapeHtml(question.answer)}</span></div>
      <div class="answer-line"><strong>${label}</strong><span>${escapeHtml(question.phrase)}</span></div>${definition}`;
  }
  const answerLabel = reviewTermLabel(question.kind);
  return `<div class="answer-line"><strong>${answerLabel}</strong><span>${escapeHtml(question.answer)}</span></div>
    ${translation}${definition}`;
}

// Hiện giải nghĩa ngay dưới tiến độ sau mỗi cặp nối đúng hoặc sai.
function matchFeedbackHtml(review) {
  const feedback = review.matchFeedback;
  if (!feedback) return "";
  const details = feedback.kind === "connector"
    ? answerDetailsHtml({
        kind: "phrasal",
        answer: feedback.answer,
        vietnamese_meaning: feedback.vietnamese_meaning,
        definition: feedback.definition,
        connectors: feedback.connectors,
      }, "connector")
    : answerDetailsHtml(feedback, "definition");
  const summary = feedback.correct
    ? `Đã tính đúng ${feedback.progress.count}/${feedback.progress.target} lần${feedback.progress.deleted ? "; mục đã đạt ngưỡng tự xóa" : ""}.`
    : "Câu này được bỏ qua, không cộng lần đúng.";
  return `<section class="card answer-feedback ${feedback.correct ? "correct" : "incorrect"}" role="status">
    <div class="answer-feedback-title">${feedback.correct ? "✓ Cặp đúng" : "Đáp án đúng"}</div>
    <div class="answer-feedback-details">${details}</div><p class="answer-feedback-note">${escapeHtml(summary)}</p>
  </section>`;
}

// Hiện đáp án trong một khung riêng; mọi câu đều chờ người học bấm Câu tiếp theo.
function answerFeedbackHtml(review, question) {
  const feedback = review.feedback;
  const statusClass = feedback.correct ? "correct" : "incorrect";
  const title = feedback.correct ? "✓ Trả lời đúng" : "Đáp án đúng";
  const resultNote = feedback.correct
    ? "Đã tính đúng " + feedback.count + "/" + feedback.target + " lần."
      + (feedback.deleted ? " Mục này đã đạt ngưỡng xóa." : "")
    : "Câu này được bỏ qua và không cộng lần đúng.";
  const nextButton = "<button class=\"button button-primary\" data-action=\"next-question\" type=\"button\">Câu tiếp theo</button>";
  return "<section class=\"card answer-feedback " + statusClass + "\" role=\"status\">"
    + "<div class=\"answer-feedback-title\">" + title + "</div>"
    + "<div class=\"answer-feedback-details\">" + answerDetailsHtml(question, review.focus) + "</div>"
    + "<p class=\"answer-feedback-note\">" + resultNote + "</p>" + nextButton + "</section>";
}

function renderTypeQuestion() {
  const review = state.review;
  const question = review.questions[0];
  const connectorMode = review.focus === "connector";
  const clozeMode = review.focus === "cloze";
  const definitionTitle = question.kind === "word" ? "Từ nào có nghĩa này?"
    : question.kind === "phrasal" ? "Phrasal verb nào có nghĩa này?"
      : `${reviewTermLabel(question.kind)} nào có nghĩa này?`;
  const typedLabel = question.kind === "word" || question.kind === "phrasal"
    ? "Từ tiếng Anh / phrasal verb" : reviewTermLabel(question.kind);
  // Giữ nguyên câu hỏi trên màn hình trong lúc hiển thị phản hồi.
  if (review.feedback) {
    const title = connectorMode ? "Phrasal verb này đi với từ nối nào?"
      : clozeMode ? "Từ nào hoàn thành collocation hoặc idiom?" : definitionTitle;
    const subtitle = connectorMode ? "Nhập một trong các từ nối đã lưu cho cụm."
      : clozeMode ? "Đọc định nghĩa rồi điền từ còn thiếu trong cụm." : `Nhập ${typedLabel.toLocaleLowerCase()} rồi kiểm tra.`;
    return pageHeading("PHẢN HỒI ÔN TẬP", title, subtitle)
      + progressHtml(review, review.questions.length)
      + reviewPromptCard(question, review.focus)
      + answerFeedbackHtml(review, question)
      + "<button class=\"button button-quiet\" data-action=\"home\" type=\"button\" style=\"margin-top:12px\">Kết thúc lượt ôn</button>";
  }
  return `
    ${pageHeading(connectorMode ? "ÔN TỪ NỐI" : clozeMode ? "ÔN ĐIỀN KHUYẾT" : "ÔN NHẬP TỪ", connectorMode ? "Phrasal verb này đi với từ nối nào?" : clozeMode ? "Từ nào hoàn thành collocation hoặc idiom?" : definitionTitle, connectorMode ? "Nhập một trong các từ nối đã lưu cho cụm." : clozeMode ? "Đọc định nghĩa rồi điền từ còn thiếu trong cụm." : `Nhập ${typedLabel.toLocaleLowerCase()} rồi kiểm tra.`)}
    ${progressHtml(review, review.questions.length)}
    ${review.note ? `<div class="notice">${escapeHtml(review.note)}</div>` : ""}
    ${reviewPromptCard(question, review.focus)}
    <form class="card" id="answer-form" autocomplete="off" style="margin-top:14px"><div class="field" style="margin-top:0">
      <label for="typed-answer">${connectorMode ? "Từ nối" : clozeMode ? "Từ còn thiếu" : typedLabel}</label>
      <input class="text-input" id="typed-answer" name="answer" type="text" required autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="done" placeholder="Nhập đáp án"></div>
      <button class="button button-primary" type="submit">Kiểm tra đáp án</button></form>
    <button class="button button-quiet" data-action="home" type="button" style="margin-top:12px">Kết thúc lượt ôn</button>`;
}

function renderChoiceQuestion() {
  const review = state.review;
  const question = review.questions[0];
  const connectorMode = review.focus === "connector";
  const choiceTitle = connectorMode ? "Chọn từ nối phù hợp" : `Chọn ${reviewTermLabel(question.kind).toLocaleLowerCase()} đúng`;
  // Ẩn các lựa chọn sau khi chấm để người học tập trung xem đáp án.
  if (review.feedback) {
    const title = choiceTitle;
    const subtitle = connectorMode ? "Bốn connector trong câu hỏi luôn khác nhau." : "Bốn đáp án trong câu này luôn khác nhau.";
    return pageHeading("PHẢN HỒI ÔN TẬP", title, subtitle)
      + progressHtml(review, review.questions.length)
      + reviewPromptCard(question, review.focus)
      + answerFeedbackHtml(review, question)
      + "<button class=\"button button-quiet\" data-action=\"home\" type=\"button\" style=\"margin-top:12px\">Kết thúc lượt ôn</button>";
  }
  const choices = question.options.map((option, index) => `
    <button class="button choice-option" data-action="choose-option" data-option="${escapeHtml(option)}" type="button">
      <span class="stats-pill">${String.fromCharCode(65 + index)}</span>${escapeHtml(option)}</button>`).join("");
  return `
    ${pageHeading(connectorMode ? "TRẮC NGHIỆM TỪ NỐI" : "TRẮC NGHIỆM", choiceTitle, connectorMode ? "Bốn connector trong câu hỏi luôn khác nhau." : "Bốn đáp án trong câu này luôn khác nhau.")}
    ${progressHtml(review, review.questions.length)}
    ${review.note ? `<div class="notice">${escapeHtml(review.note)}</div>` : ""}
    ${reviewPromptCard(question, review.focus)}
    <div class="choice-grid">${choices}</div>
    <button class="button button-quiet" data-action="home" type="button" style="margin-top:12px">Kết thúc lượt ôn</button>`;
}

// Tổng kết số đúng và lượng dữ liệu còn lại trong cả bốn kho.
function renderResult() {
  const review = state.review;
  const uniqueRemaining = getUniqueHeadwords().size;
  const totalEntries = state.data.words.length + state.data.phrasal_verbs.length
    + state.data.collocations.length + state.data.idioms.length;
  appRoot.innerHTML = `<div class="card"><div class="result-mark" aria-hidden="true">✓</div>
    <div class="eyebrow">ĐÃ XONG LƯỢT ÔN</div><h1>Tiến bộ từng ngày.</h1>
    <div class="result-number">${review.correct} / ${review.total} câu đúng</div>
    ${review.mode === "match" ? matchFeedbackHtml(review) : ""}
    <div class="result-details"><div>Số câu sai hoặc bỏ qua: <strong>${review.wrong}</strong></div>
      <div>Từ vựng còn lại: <strong>${uniqueRemaining} từ · ${state.data.words.length} định nghĩa</strong></div>
      <div>Phrasal verbs còn lại: <strong>${state.data.phrasal_verbs.length}</strong></div>
      <div>Collocations còn lại: <strong>${state.data.collocations.length}</strong></div>
      <div>Idioms còn lại: <strong>${state.data.idioms.length}</strong></div>
      <div>Tổng mục còn trong kho: <strong>${totalEntries}</strong></div></div>
    <div class="button-stack" style="margin-top:22px">
      <button class="button button-primary" data-action="review-setup" type="button" ${totalEntries < 2 ? "disabled" : ""}>Ôn lượt mới</button>
      <button class="button" data-action="home" type="button">Trang chính</button></div></div>`;
}

// Chọn đúng màn hình, rồi cập nhật nội dung sau mỗi câu trả lời.
function render() {
  if (state.screen === "add") renderAddScreen();
  else if (state.screen === "add-phrasal") renderAddPhrasalScreen();
  else if (state.screen === "manage") renderManageScreen();
  else if (state.screen === "edit") renderEditScreen();
  else if (state.screen === "setup") renderReviewSetup();
  else if (state.screen === "review") {
    const review = state.review;
    const remaining = review.mode === "match" ? review.leftItems.length : review.questions.length;
    if (!remaining) renderResult();
    else if (review.mode === "match") appRoot.innerHTML = renderMatchQuestion();
    else if (review.mode === "type") appRoot.innerHTML = renderTypeQuestion();
    else appRoot.innerHTML = renderChoiceQuestion();
  } else renderHome();
}

// Cộng đúng bộ đếm của mục nghĩa/cụm đang được hỏi và xóa đúng kho khi tới ngưỡng.
function recordCorrect(item) {
  const record = item.record;
  record.correct_count = Math.max(0, Number.parseInt(record.correct_count, 10) || 0) + 1;
  const target = positiveInteger(record.delete_after, 3);
  record.delete_after = target;
  const deleted = record.correct_count >= target;
  if (deleted) {
    const collection = entryCollection(item.kind);
    const index = collection.indexOf(record);
    if (index >= 0) collection.splice(index, 1);
  }
  return { count: record.correct_count, target, deleted };
}

// Xóa một hàng đợi theo ID để phân biệt các bản ghi cùng nội dung.
function removeById(items, id) {
  const index = items.findIndex((item) => item.id === id);
  if (index >= 0) items.splice(index, 1);
}

// Tạo danh sách bốn đáp án khác nhau từ đầu từ hoặc từ nối phù hợp.
function createChoiceOptions(item, allLabels, focus) {
  const accepted = focus === "connector" ? item.connectors : [item.answer];
  const correct = randomSample(accepted, 1)[0];
  const distractors = randomSample([...allLabels.entries()]
    // Một connector khác cũng được giữ nếu là đáp án hợp lệ của cùng cụm.
    .filter(([key]) => key !== wordKey(correct))
    .map(([, label]) => label), 3);
  return randomSample([correct, ...distractors], 4);
}

// Bắt đầu lượt ôn với phạm vi, nội dung và số mục người dùng chọn.
function beginReview(mode, requestedAmount, scope, focus) {
  const pool = makeReviewPool(scope, focus);
  if (focus === "cloze" && mode !== "type") {
    window.alert("Kiểu điền khuyết collocations và idioms dùng hình thức tự nhập đáp án.");
    return;
  }
  if (pool.length < 2) {
    window.alert("Phạm vi và nội dung đã chọn cần ít nhất 2 mục để bắt đầu ôn.");
    state.screen = "setup";
    render();
    return;
  }
  const availableLabels = getChoiceLabels(pool, focus);
  if (mode === "choice" && availableLabels.size < 4) {
    window.alert(`Trắc nghiệm cần ít nhất 4 ${focus === "connector" ? "từ nối" : "đáp án"} khác nhau.`);
    state.screen = "setup";
    render();
    return;
  }
  // Khi câu hỏi hiển thị định nghĩa, không lặp định nghĩa trong cùng lượt.
  const questionPool = focus === "connector" ? pool : uniqueDefinitionPool(pool);
  const amount = Math.min(requestedAmount, questionPool.length);
  const rows = randomSample(questionPool, amount).map((item, index) => ({
    ...item,
    id: `review-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 8)}`,
  }));
  if (focus === "connector") {
    // Gom theo động từ đầu tiên để nhận ra look up/look for dù connector khác nhau.
    const repeatedVerbs = new Map();
    for (const item of rows) {
      const key = wordKey(item.answer).split(/\s+/)[0];
      if (!repeatedVerbs.has(key)) repeatedVerbs.set(key, []);
      repeatedVerbs.get(key).push(item);
    }
    // Kèm nghĩa của từng mục khi hai phrasal verbs trong lượt trông giống nhau.
    for (const matchingItems of repeatedVerbs.values()) {
      if (matchingItems.length > 1) {
        for (const item of matchingItems) item.promptDefinition = item.definition;
      }
    }
  }
  state.data.settings.review_count = requestedAmount;
  state.data.settings.review_scope = scope;
  state.data.settings.review_focus = focus;
  saveData();
  state.review = {
    mode, scope, focus,
    // Xáo riêng hai cột một lần để vị trí không đổi sau thao tác chọn.
    leftItems: mode === "match" ? randomSample(rows, rows.length) : [],
    rightItems: [],
    questions: [],
    selectedLeftId: null,
    selectedRightId: null,
    total: rows.length,
    correct: 0,
    wrong: 0,
    note: "",
    feedback: null,
    matchFeedback: null,
  };

  if (mode === "match" && focus === "connector") {
    // Tạo một thẻ bên phải cho từng cụm, kể cả khi nhiều cụm có cùng connector.
    state.review.rightItems = makeConnectorItems(state.review.leftItems);
    state.review.note = "Mỗi cụm có một thẻ connector ở cột bên kia; connector trùng nhau hiện thành các thẻ riêng.";
  } else if (mode === "match") {
    // Các định nghĩa bên phải giữ bản ghi riêng để cộng đúng bộ đếm của định nghĩa được ghép.
    state.review.rightItems = randomSample(rows, rows.length);
    state.review.note = "Nối mục từ hoặc cụm với định nghĩa phù hợp.";
  } else if (mode === "choice") {
    state.review.questions = rows.map((item) => ({ ...item, options: createChoiceOptions(item, availableLabels, focus) }));
    state.review.note = "Chọn một trong bốn đáp án khác nhau.";
  } else {
    state.review.questions = rows;
    state.review.note = focus === "connector"
      ? "Đọc phrasal verb rồi nhập một từ nối đi kèm."
      : focus === "cloze" ? "Đọc định nghĩa và cụm bị khuyết, rồi nhập từ gốc."
        : "Đọc định nghĩa rồi nhập từ hoặc phrasal verb.";
  }

  state.screen = "review";
  render();
  appRoot.focus({ preventScroll: true });
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// Hoàn tất câu hỏi dạng nhập/trắc nghiệm rồi chuyển sang mục tiếp theo.
function finishQuestion() {
  // Bỏ câu hiện tại và xóa phản hồi trước khi vẽ câu tiếp theo.
  state.review.questions.shift();
  state.review.feedback = null;
  state.review.note = "";
  render();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// Hiện phản hồi và chờ nút Câu tiếp theo cho cả câu đúng lẫn câu sai.
function showQuestionFeedback(question, correct, progress = null) {
  const review = state.review;
  review.feedback = {
    correct,
    count: progress?.count ?? 0,
    target: progress?.target ?? positiveInteger(question.record.delete_after, 3),
    deleted: progress?.deleted ?? false,
  };
  render();
}

// So sánh hai lựa chọn; connector trùng có thẻ riêng, còn sai thì bỏ qua không cộng tiến độ.
function checkMatchingPair() {
  const review = state.review;
  const left = review.leftItems.find((row) => row.id === review.selectedLeftId);
  const right = review.rightItems.find((row) => row.id === review.selectedRightId);
  if (!left || !right) return;

  if (review.focus === "connector") {
    const connector = right.connector;
    const accepted = left.connectors.some((value) => wordKey(value) === wordKey(connector));
    if (accepted) {
      const progress = recordCorrect(left);
      review.correct += 1;
      review.matchFeedback = {
        correct: true, kind: "connector", answer: left.answer,
        vietnamese_meaning: left.vietnamese_meaning, definition: left.definition,
        connectors: left.connectors, progress,
      };
      removeById(review.leftItems, left.id);
      saveData();
    } else {
      review.wrong += 1;
      review.matchFeedback = {
        correct: false, kind: "connector", answer: left.answer,
        vietnamese_meaning: left.vietnamese_meaning, definition: left.definition,
        connectors: left.connectors,
      };
      removeById(review.leftItems, left.id);
    }
    // Cân bằng lại hai cột để số thẻ connector luôn bằng số phrasal verbs còn lại.
    review.rightItems = makeConnectorItems(review.leftItems);
  } else {
    // Chỉ ghép cùng loại kho và cùng đầu từ; nghĩa nào cũng được nếu đầu từ bị trùng.
    const accepted = left.kind === right.kind && wordKey(left.answer) === wordKey(right.answer);
    if (accepted) {
      const progress = recordCorrect(right);
      review.correct += 1;
      review.matchFeedback = {
        correct: true, kind: right.kind, answer: right.answer,
        vietnamese_meaning: right.vietnamese_meaning, definition: right.definition, progress,
      };
      removeById(review.leftItems, left.id);
      removeById(review.rightItems, right.id);
      saveData();
    } else {
      review.wrong += 1;
      const solution = review.rightItems.find((item) => item.kind === left.kind && wordKey(item.answer) === wordKey(left.answer));
      if (solution) {
        review.matchFeedback = {
          correct: false, kind: solution.kind, answer: solution.answer,
          vietnamese_meaning: solution.vietnamese_meaning, definition: solution.definition,
        };
        removeById(review.rightItems, solution.id);
      } else {
        review.matchFeedback = {
          correct: false, kind: left.kind, answer: left.answer,
          vietnamese_meaning: left.vietnamese_meaning, definition: left.definition,
        };
        removeById(review.rightItems, right.id);
      }
      removeById(review.leftItems, left.id);
    }
  }
  review.selectedLeftId = null;
  review.selectedRightId = null;
  render();
}

// Chấm câu nhập; câu sai hiện từ/cụm hoặc các connector đúng rồi chuyển tiếp.
function submitTypedAnswer(form) {
  const review = state.review;
  if (review.feedback) return;
  const question = review.questions[0];
  const guess = String(new FormData(form).get("answer") ?? "").trim();
  if (!guess) return;
  const acceptedAnswers = review.focus === "connector" ? question.connectors : [question.answer];
  const accepted = acceptedAnswers.some((answer) => {
    if (review.focus === "connector") return wordKey(answer) === wordKey(guess);
    if (question.kind === "word" || review.focus === "cloze") return typedWordMatches(guess, answer);
    return wordKey(answer) === wordKey(guess);
  });
  if (accepted) {
    const progress = recordCorrect(question);
    review.correct += 1;
    saveData();
    showQuestionFeedback(question, true, progress);
  } else {
    review.wrong += 1;
    showQuestionFeedback(question, false);
  }
}

// Chấm trắc nghiệm từ/cụm hoặc connector; đáp án sai không tăng bộ đếm.
function submitChoiceAnswer(answer) {
  const review = state.review;
  if (review.feedback) return;
  const question = review.questions[0];
  const acceptedAnswers = review.focus === "connector" ? question.connectors : [question.answer];
  const accepted = acceptedAnswers.some((value) => wordKey(value) === wordKey(answer));
  if (accepted) {
    const progress = recordCorrect(question);
    review.correct += 1;
    saveData();
    showQuestionFeedback(question, true, progress);
  } else {
    review.wrong += 1;
    showQuestionFeedback(question, false);
  }
}

// Xuất toàn bộ bốn kho cùng thiết lập dưới dạng một file JSON.
function exportData() {
  const json = JSON.stringify(state.data, null, 2);
  const file = new Blob([json], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = "vocabulary.json";
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  state.notice = "Đã xuất file vocabulary.json để sao lưu hoặc chuyển giữa máy tính và điện thoại.";
  state.noticeType = "success";
  renderHome();
}

// Sự kiện bấm dùng chung để xử lý các nút trên mọi màn hình.
appRoot.addEventListener("click", (event) => {
  const button = event.target.closest("[data-action]");
  if (!button || button.disabled) return;
  const action = button.dataset.action;
  if (action === "home") {
    state.screen = "home";
    state.review = null;
    state.editing = null;
    render();
  } else if (action === "add-screen") {
    state.screen = "add";
    state.notice = "";
    render();
  } else if (action === "add-phrasal-screen") {
    state.screen = "add-phrasal";
    state.notice = "";
    render();
  } else if (action === "manage") {
    state.screen = "manage";
    state.editing = null;
    state.notice = "";
    render();
  } else if (action === "edit-entry") {
    state.editing = { kind: button.dataset.kind, index: Number.parseInt(button.dataset.index, 10) };
    state.screen = "edit";
    state.notice = "";
    render();
  } else if (action === "delete-entry") {
    const kind = button.dataset.kind;
    const index = Number.parseInt(button.dataset.index, 10);
    const collection = entryCollection(kind);
    const entry = collection[index];
    if (!entry) return;
    const title = kind === "word" ? entry.word : kind === "phrasal" ? entry.phrasal_verb : entry.phrase;
    if (!window.confirm(`Xóa mục “${title}”${entry.definition ? ` — ${entry.definition}` : ""}? Nếu đang đăng nhập, thao tác này sẽ đồng bộ lên kho dùng chung.`)) return;
    collection.splice(index, 1);
    if (!saveData()) return;
    state.editing = null;
    state.notice = `Đã xóa mục “${title}”.`;
    state.noticeType = "success";
    state.screen = "manage";
    render();
  } else if (action === "review-setup") {
    if (state.data.words.length + state.data.phrasal_verbs.length
      + state.data.collocations.length + state.data.idioms.length < 2) {
      window.alert("Cần ít nhất 2 mục đã lưu để bắt đầu ôn.");
      return;
    }
    state.setupScope = state.data.settings.review_scope;
    state.setupFocus = state.data.settings.review_focus;
    state.screen = "setup";
    state.notice = "";
    render();
  } else if (action === "start-review") {
    const requested = positiveInteger(document.getElementById("review-count").value, 0);
    if (!requested || requested > 1000) {
      window.alert("Số mục phải là số nguyên từ 1 đến 1000.");
      return;
    }
    const scope = document.getElementById("review-scope").value;
    const focus = scope === "words" ? "definition" : document.getElementById("review-focus").value;
    beginReview(button.dataset.mode, requested, scope, focus);
  } else if (action === "add-related") {
    appendRelatedEntry(button.dataset.kind);
  } else if (action === "remove-related") {
    button.closest("[data-related-entry]")?.remove();
  } else if (action === "select-left") {
    state.review.selectedLeftId = state.review.selectedLeftId === button.dataset.id ? null : button.dataset.id;
    if (state.review.selectedLeftId && state.review.selectedRightId) checkMatchingPair();
    else render();
  } else if (action === "select-right") {
    state.review.selectedRightId = state.review.selectedRightId === button.dataset.id ? null : button.dataset.id;
    if (state.review.selectedLeftId && state.review.selectedRightId) checkMatchingPair();
    else render();
  } else if (action === "choose-option") {
    submitChoiceAnswer(button.dataset.option);
  } else if (action === "next-question") {
    // Câu đúng và sai đều chỉ chuyển tiếp sau khi người học bấm nút này.
    if (state.review?.feedback) finishQuestion();
  } else if (action === "sync-cloud") {
    syncCloudNow();
  } else if (action === "load-cloud" || action === "upload-local") {
    resolveCloudConflict(action);
  } else if (action === "cloud-logout") {
    signOutCloud();
  } else if (action === "install") {
    installApp();
  } else if (action === "export") {
    exportData();
  } else if (action === "import") {
    importInput.click();
  }
});

// Thay giao diện thiết lập ngay khi người dùng đổi phạm vi hoặc dạng nội dung.
appRoot.addEventListener("change", (event) => {
  if (event.target.id === "review-scope") {
    state.setupScope = event.target.value;
    const availableKinds = kindsForScope(state.setupScope);
    if (state.setupFocus === "connector" && !availableKinds.includes("phrasal")) state.setupFocus = "definition";
    if (state.setupFocus === "cloze" && !availableKinds.some((kind) => kind === "collocation" || kind === "idiom")) state.setupFocus = "definition";
    renderReviewSetup();
  } else if (event.target.id === "review-focus") {
    state.setupFocus = event.target.value;
    renderReviewSetup();
  }
});

// Lưu từ vựng hoặc phrasal verb mới với bộ đếm khởi tạo riêng.
appRoot.addEventListener("submit", (event) => {
  event.preventDefault();
  const formData = new FormData(event.target);
  if (event.target.id === "add-form") {
    const word = capitalizeInitial(formData.get("word"));
    const definition = String(formData.get("definition") ?? "").trim();
    const vietnamese_meaning = String(formData.get("vietnamese_meaning") ?? "").trim();
    const target = positiveInteger(formData.get("delete_after"), 0);
    if (!word || !definition || !target || target > 10000) {
      window.alert("Nhập từ, định nghĩa và số lần đúng hợp lệ từ 1 đến 10000.");
      return;
    }
    // Mỗi collocation và idiom được lưu thành một mục độc lập gắn với từ gốc.
    const collocations = collectRelatedEntries(event.target, "collocation", word);
    if (!collocations.valid) {
      window.alert(collocations.error);
      return;
    }
    const idioms = collectRelatedEntries(event.target, "idiom", word);
    if (!idioms.valid) {
      window.alert(idioms.error);
      return;
    }
    state.data.words.push({ word, definition, vietnamese_meaning, correct_count: 0, delete_after: target });
    state.data.collocations.push(...collocations.entries);
    state.data.idioms.push(...idioms.entries);
    if (!saveData()) return;
    state.notice = `Đã lưu định nghĩa cho “${word}”.`;
    state.noticeType = "success";
    state.screen = "home";
    render();
  } else if (event.target.id === "add-phrasal-form") {
    const phrasal_verb = String(formData.get("phrasal_verb") ?? "").trim();
    const definition = String(formData.get("definition") ?? "").trim();
    const vietnamese_meaning = String(formData.get("vietnamese_meaning") ?? "").trim();
    const connectors = normalizeConnectors(formData.get("connectors"));
    const target = positiveInteger(formData.get("delete_after"), 0);
    if (!phrasal_verb || !definition || !connectors.length || !target || target > 10000) {
      window.alert("Nhập phrasal verb, định nghĩa, ít nhất một từ nối và số lần đúng hợp lệ từ 1 đến 10000.");
      return;
    }
    state.data.phrasal_verbs.push({ phrasal_verb, definition, vietnamese_meaning, connectors, correct_count: 0, delete_after: target });
    if (!saveData()) return;
    state.notice = `Đã lưu phrasal verb “${phrasal_verb}”.`;
    state.noticeType = "success";
    state.screen = "home";
    render();
  } else if (event.target.id === "edit-form") {
    const { kind, index } = state.editing ?? {};
    const collection = entryCollection(kind);
    const entry = collection[index];
    if (!entry) {
      state.screen = "manage";
      render();
      return;
    }
    const rawTerm = String(formData.get("term") ?? "").trim();
    const term = kind === "word" ? capitalizeInitial(rawTerm) : rawTerm;
    const headword = kind === "collocation" || kind === "idiom"
      ? capitalizeInitial(formData.get("headword")) : "";
    const definition = String(formData.get("definition") ?? "").trim();
    const vietnamese_meaning = String(formData.get("vietnamese_meaning") ?? "").trim();
    const delete_after = positiveInteger(formData.get("delete_after"), 0);
    const connectors = kind === "phrasal" ? normalizeConnectors(formData.get("connectors")) : null;
    if (!term || !definition || !delete_after || delete_after > 10000
      || (kind === "phrasal" && !connectors.length)
      || ((kind === "collocation" || kind === "idiom") && !containsWholeTerm(term, headword))) {
      window.alert("Kiểm tra từ/cụm, từ gốc, định nghĩa, từ nối và ngưỡng tự xóa (1–10000).");
      return;
    }
    if (kind === "word") entry.word = term;
    else if (kind === "phrasal") {
      entry.phrasal_verb = term;
      entry.connectors = connectors;
    } else {
      entry.phrase = term;
      entry.word = headword;
    }
    entry.definition = definition;
    entry.vietnamese_meaning = vietnamese_meaning;
    entry.delete_after = delete_after;
    if (!saveData()) return;
    state.notice = `Đã cập nhật “${term}”; bộ đếm hiện tại được giữ nguyên.`;
    state.noticeType = "success";
    state.editing = null;
    state.screen = "manage";
    render();
  } else if (event.target.id === "answer-form") {
    submitTypedAnswer(event.target);
  } else if (event.target.id === "cloud-login-form") {
    submitCloudAuth(event.target, false);
  } else if (event.target.id === "cloud-signup-form") {
    submitCloudAuth(event.target, true);
  }
});

// Gợi ý khi đang nhập một từ đã có trong kho.
appRoot.addEventListener("input", (event) => {
  if (event.target.id === "manage-search") {
    // Lọc trực tiếp thẻ hiện có để ô tìm kiếm không mất con trỏ sau mỗi ký tự.
    const query = wordKey(event.target.value);
    const cards = [...appRoot.querySelectorAll(".entry-card")];
    let visibleCount = 0;
    for (const card of cards) {
      card.hidden = query && !wordKey(card.dataset.search).includes(query);
      if (!card.hidden) visibleCount += 1;
    }
    for (const section of appRoot.querySelectorAll("[data-entry-section]")) {
      const sectionCards = [...section.querySelectorAll(".entry-card")];
      section.hidden = Boolean(query) && (sectionCards.length === 0 || sectionCards.every((card) => card.hidden));
    }
    const count = document.getElementById("manage-count");
    if (count) count.textContent = query
      ? `Hiện ${visibleCount}/${cards.length} mục`
      : `${cards.length} mục`;
    const noResults = document.getElementById("manage-no-results");
    if (noResults) noResults.hidden = !query || visibleCount > 0;
    return;
  }
  if (event.target.id !== "new-word") return;
  const key = wordKey(event.target.value);
  const count = state.data.words.filter((item) => wordKey(item.word) === key).length;
  const hint = document.getElementById("duplicate-hint");
  if (hint) hint.textContent = count
    ? `Kho đã có ${count} định nghĩa của từ này. Mục mới sẽ có bộ đếm độc lập.`
    : "Bạn có thể lưu cùng một từ với nhiều định nghĩa.";
});

// Nhập JSON từ thiết bị khác; dữ liệu nhập sẽ thay toàn bộ bốn kho hiện tại.
importInput.addEventListener("change", async () => {
  const file = importInput.files?.[0];
  if (!file) return;
  try {
    const raw = JSON.parse(await file.text());
    if (!raw || !["words", "phrasal_verbs", "collocations", "idioms"].some((key) => Array.isArray(raw[key]))) {
      throw new Error("File cần có ít nhất một danh sách từ, phrasal verbs, collocations hoặc idioms.");
    }
    const imported = normalizeData(raw);
    const total = imported.words.length + imported.phrasal_verbs.length + imported.collocations.length + imported.idioms.length;
    if (!window.confirm(`Thay kho hiện tại bằng ${imported.words.length} mục từ vựng, ${imported.phrasal_verbs.length} phrasal verbs, ${imported.collocations.length} collocations và ${imported.idioms.length} idioms từ file ${file.name}?`)) {
      importInput.value = "";
      return;
    }
    state.data = imported;
    if (!saveData()) return;
    state.screen = "home";
    state.notice = `Đã nhập ${total} mục: ${imported.words.length} từ vựng, ${imported.phrasal_verbs.length} phrasal verbs, ${imported.collocations.length} collocations và ${imported.idioms.length} idioms.`;
    state.noticeType = "success";
    render();
  } catch (error) {
    window.alert(`Không đọc được file JSON: ${error.message}`);
  } finally {
    importInput.value = "";
  }
});

// Nút nhà luôn đưa người dùng về trang chính.
document.getElementById("home-button").addEventListener("click", () => {
  state.screen = "home";
  state.review = null;
  render();
  window.scrollTo({ top: 0, behavior: "smooth" });
});

// Chrome gửi sự kiện này khi ứng dụng đã đủ điều kiện để cài trực tiếp.
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  deferredInstallPrompt = event;
  if (state.screen === "home") renderHome();
});

// Mở hộp thoại cài đặt bằng tương tác chủ động của người dùng.
async function installApp() {
  if (!deferredInstallPrompt) return;
  const promptEvent = deferredInstallPrompt;
  deferredInstallPrompt = null;
  await promptEvent.prompt();
  const choice = await promptEvent.userChoice;
  state.notice = choice?.outcome === "accepted"
    ? "Đã bắt đầu cài ứng dụng lên màn hình chính."
    : "Bạn có thể cài ứng dụng sau từ menu Chrome.";
  state.noticeType = choice?.outcome === "accepted" ? "success" : "";
  if (state.screen === "home") renderHome();
}

window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  state.notice = "Ứng dụng đã được thêm vào điện thoại.";
  state.noticeType = "success";
  if (state.screen === "home") renderHome();
});

// Khi có mạng trở lại, kiểm tra kho chung hoặc gửi các thay đổi đang chờ.
window.addEventListener("online", () => {
  if (state.screen !== "home" || !state.cloudSession || !cloudConfigured) return;
  if (state.cloudReady) syncCloudNow();
  else reconcileCloudData();
});

// Khi quay lại trang đang mở, nhận thay đổi từ thiết bị khác trước lần sửa kế tiếp.
window.addEventListener("focus", () => {
  if (state.screen !== "home" || !state.cloudSession || !cloudConfigured) return;
  if (state.cloudReady) syncCloudData().catch((error) => {
    state.cloudNotice = `Chưa kiểm tra được kho dùng chung: ${error.message}.`;
    state.cloudNoticeType = "warning";
    renderHome();
  });
  else reconcileCloudData();
});

// Đăng ký Service Worker để lưu các tài nguyên giao diện dùng ngoại tuyến.
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./service-worker.js").catch((error) => {
      console.warn("Không đăng ký được chế độ ngoại tuyến:", error);
    });
  });
}

render();
initializeCloudSession();
