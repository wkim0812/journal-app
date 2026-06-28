// ---------- Storage helpers ----------
// All per-user data (entries, settings, planned calendar days, the
// monthly-plan-shown flag) is namespaced by the signed-in username, falling
// back to a shared "guest" bucket when nobody is logged in. This keeps each
// account's journal separate instead of one global pool.
const STORAGE_KEYS = { entries: "journal_entries", settings: "journal_settings" };

function scopedKey(base) {
 const user = getSession();
 return `${base}__${user || "guest"}`;
}

function loadEntries() {
 return JSON.parse(localStorage.getItem(scopedKey(STORAGE_KEYS.entries)) || "[]");
}
function saveEntries(entries) {
 localStorage.setItem(scopedKey(STORAGE_KEYS.entries), JSON.stringify(entries));
}
function loadSettings() {
 return JSON.parse(
 localStorage.getItem(scopedKey(STORAGE_KEYS.settings)) ||
 JSON.stringify({ timeFrames: ["Morning", "Evening"], freqCount: 1, freqPeriod: "day" })
 );
}
function saveSettings(settings) {
 localStorage.setItem(scopedKey(STORAGE_KEYS.settings), JSON.stringify(settings));
}

// ---------- Gemini API key + favorited AI resources ----------
const GEMINI_KEY_STORAGE = "gemini_api_key";
const FAVORITES_STORAGE = "favorite_resources";
const GEMINI_MODEL = "gemini-2.0-flash";

function loadGeminiKey() {
 return localStorage.getItem(scopedKey(GEMINI_KEY_STORAGE)) || "";
}
function saveGeminiKey(key) {
 localStorage.setItem(scopedKey(GEMINI_KEY_STORAGE), key);
}

function loadFavoriteResources() {
 return JSON.parse(localStorage.getItem(scopedKey(FAVORITES_STORAGE)) || "[]");
}
function saveFavoriteResources(list) {
 localStorage.setItem(scopedKey(FAVORITES_STORAGE), JSON.stringify(list));
}
function isResourceFavorited(url) {
 return loadFavoriteResources().some((r) => r.url === url);
}
function toggleFavoriteResource(resource) {
 const list = loadFavoriteResources();
 const idx = list.findIndex((r) => r.url === resource.url);
 if (idx >= 0) list.splice(idx, 1);
 else list.push(resource);
 saveFavoriteResources(list);
}

function heartIconSvg(filled) {
 return filled
 ? `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 21s-7.5-4.6-10.2-9.6C0.4 8.7 1.8 5 5.4 5c2 0 3.6 1.2 4.6 2.8C11 6.2 12.6 5 14.6 5c3.6 0 5 3.7 3.6 6.4C19.5 16.4 12 21 12 21z"/></svg>`
 : `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" d="M12 21s-7.5-4.6-10.2-9.6C0.4 8.7 1.8 5 5.4 5c2 0 3.6 1.2 4.6 2.8C11 6.2 12.6 5 14.6 5c3.6 0 5 3.7 3.6 6.4C19.5 16.4 12 21 12 21z"/></svg>`;
}

// ---------- Gemini API calls ----------
async function callGemini(apiKey, payload) {
 const res = await fetch(
 `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(apiKey)}`,
 {
 method: "POST",
 headers: { "Content-Type": "application/json" },
 body: JSON.stringify(payload),
 }
 );
 if (!res.ok) throw new Error(`Gemini request failed (${res.status})`);
 const data = await res.json();
 return data.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
}

function extractJson(text) {
 const match = text.match(/\{[\s\S]*\}/);
 if (!match) throw new Error("No JSON in AI response");
 return JSON.parse(match[0]);
}

async function generateDailySummary(apiKey, sections) {
 const prompt = `You are a gentle, supportive journaling assistant. A user wrote the following entries for one day.

Morning: ${sections.morning || "(nothing written)"}
Afternoon: ${sections.afternoon || "(nothing written)"}
Night: ${sections.night || "(nothing written)"}

Respond with ONLY valid JSON, no markdown code fences, in this exact shape:
{
 "morningSummary": "1-2 sentence empathetic summary of the morning entry, or empty string if nothing was written",
 "afternoonSummary": "1-2 sentence empathetic summary of the afternoon entry, or empty string if nothing was written",
 "nightSummary": "1-2 sentence empathetic summary of the night entry, or empty string if nothing was written",
 "predominantEmotion": "exactly one of: Joy, Gratitude, Calm, Sadness, Anxiety, Anger, Stress, Neutral",
 "severe": true or false, true only if the writing shows signs of intense emotional distress that may call for extra support resources,
 "severityReason": "short phrase describing why, empty string if severe is false"
}`;
 const text = await callGemini(apiKey, { contents: [{ parts: [{ text: prompt }] }] });
 return extractJson(text);
}

async function generateResources(apiKey, severityReason) {
 const prompt = `A journaling app user wrote an entry showing signs of: ${severityReason}. Using web search, find 3 to 5 real, currently accessible, helpful online resources (articles, hotlines, or support organizations) relevant to this. Respond with ONLY valid JSON, no markdown code fences, in this exact shape:
{
 "resources": [
 { "title": "resource title", "summary": "1-2 sentence summary", "url": "https://..." }
 ]
}
Only include resources with real, working URLs you found via search.`;
 const text = await callGemini(apiKey, {
 contents: [{ parts: [{ text: prompt }] }],
 tools: [{ google_search: {} }],
 });
 const parsed = extractJson(text);
 return Array.isArray(parsed.resources) ? parsed.resources : [];
}

// One-time migration: carry over data saved before per-user scoping existed
// into the shared "guest" bucket, so nothing already written is lost.
function migrateLegacyKey(oldKey, base) {
 const guestKey = `${base}__guest`;
 const legacy = localStorage.getItem(oldKey);
 if (legacy !== null && localStorage.getItem(guestKey) === null) {
 localStorage.setItem(guestKey, legacy);
 }
}

// ---------- Time frame detection ----------
function currentTimeFrame(date = new Date()) {
 const h = date.getHours();
 if (h >= 5 && h < 12) return "Morning";
 if (h >= 12 && h < 17) return "Afternoon";
 if (h >= 17 && h < 21) return "Evening";
 return "Night";
}

// ---------- Emotion lexicon ----------
// Each entry can be a single word or a multi-word phrase. Longer/more specific
// phrases are matched first so context (e.g. "not happy", "a bit anxious")
// is captured rather than just isolated keywords.
const EMOTION_LEXICON = {
 Joy: [
 "happy", "happiness", "joy", "joyful", "joyous", "excited", "exciting", "glad", "great", "wonderful",
 "fantastic", "fun", "enjoyed", "enjoyable", "love", "loved", "loving", "amazing", "delighted", "delightful",
 "cheerful", "cheery", "proud", "thrilled", "ecstatic", "elated", "upbeat", "lighthearted", "lighthearted",
 "smiling", "laughed", "laughing", "blast", "best day", "made my day", "over the moon", "on top of the world",
 "in good spirits", "feeling good", "feeling great", "pleased", "satisfied", "energized", "optimistic", "hopeful",
 ],
 Gratitude: [
 "grateful", "gratitude", "thankful", "thank you", "thanks", "blessed", "appreciate", "appreciative",
 "appreciated", "fortunate", "lucky", "means a lot", "owe so much", "count my blessings",
 ],
 Calm: [
 "calm", "calmness", "peaceful", "peace", "relaxed", "relaxing", "content", "contentment", "at ease",
 "serene", "serenity", "balanced", "rested", "settled", "grounded", "steady", "quiet mind", "mellow",
 "unwound", "chilled out", "at peace", "still",
 ],
 Sadness: [
 "sad", "sadness", "down", "depressed", "depressing", "lonely", "loneliness", "unhappy", "cried", "crying",
 "cry", "tearful", "hurt", "hurting", "grief", "grieving", "miserable", "heartbroken", "heartache", "empty",
 "numb", "hopeless", "hopelessness", "discouraged", "disheartened", "low", "blue", "gloomy", "isolated",
 "withdrawn", "worthless", "let down", "rough day", "hard day", "tough day", "not myself", "lost interest",
 ],
 Anxiety: [
 "anxious", "anxiety", "worried", "worry", "worrying", "nervous", "nervousness", "scared", "afraid", "fear",
 "fearful", "panicked", "panicking", "panic", "uneasy", "unease", "overthinking", "dread", "dreading",
 "on edge", "restless", "racing thoughts", "can't relax", "couldn't relax", "tense", "jittery", "apprehensive",
 "what if", "spiraling", "second-guessing", "insecure", "uncertain", "unsettled", "nail-biting",
 ],
 Anger: [
 "angry", "anger", "mad", "furious", "fury", "frustrated", "frustrating", "frustration", "annoyed",
 "annoying", "irritated", "irritating", "resentful", "resentment", "rage", "raging", "fed up", "pissed",
 "snapped", "lost my temper", "boiling", "seething", "outraged", "infuriating", "bitter",
 ],
 Stress: [
 "stressed", "stress", "stressful", "overwhelmed", "overwhelming", "exhausted", "exhausting", "tired",
 "drained", "burnt out", "burned out", "burnout", "pressure", "busy", "chaotic", "chaos", "swamped",
 "overworked", "no time", "too much to do", "running on empty", "stretched thin", "can't keep up",
 ],
};

// Words/phrases right before a keyword that flip or soften its meaning.
const NEGATORS = ["not", "n't", "no longer", "never", "hardly", "barely", "without"];
// Words that amplify the strength of whatever keyword follows.
const INTENSIFIERS = ["very", "really", "extremely", "so", "incredibly", "deeply", "totally", "completely", "utterly", "super"];
// Words that soften the strength of whatever keyword follows.
const DIMINISHERS = ["a bit", "a little", "slightly", "somewhat", "kind of", "sort of", "mildly"];


function detectEmotion(text) {
 const lower = text.toLowerCase();
 const words = lower.match(/[a-z']+/g) || [];
 const scores = {};
 for (const emotion of Object.keys(EMOTION_LEXICON)) scores[emotion] = 0;

 for (const [emotion, phrases] of Object.entries(EMOTION_LEXICON)) {
 // Check longer phrases first so multi-word matches aren't shadowed by
 // a single-word match inside them.
 const sorted = [...phrases].sort((a, b) => b.split(" ").length - a.split(" ").length);
 for (const phrase of sorted) {
 const phraseWords = phrase.split(" ");
 for (let i = 0; i <= words.length - phraseWords.length; i++) {
 let isMatch = true;
 for (let j = 0; j < phraseWords.length; j++) {
 if (words[i + j] !== phraseWords[j]) {
 isMatch = false;
 break;
 }
 }
 if (!isMatch) continue;

 // Look a few words back for negation/intensity context.
 const windowStr = words.slice(Math.max(0, i - 3), i).join(" ");
 let weight = 1;
 if (NEGATORS.some((n) => windowStr.includes(n))) {
 weight = 0; // negated mentions don't count toward this emotion
 } else if (INTENSIFIERS.some((n) => windowStr.includes(n))) {
 weight = 1.5;
 } else if (DIMINISHERS.some((n) => windowStr.includes(n))) {
 weight = 0.5;
 }
 scores[emotion] += weight;
 }
 }
 }

 let predominant = "Neutral";
 let max = 0;
 for (const [emotion, score] of Object.entries(scores)) {
 if (score > max) {
 max = score;
 predominant = emotion;
 }
 }
 return { predominant, scores };
}

// ---------- Tabs ----------
document.querySelectorAll(".tab-btn").forEach((btn) => {
 btn.addEventListener("click", () => {
 document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
 document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
 btn.classList.add("active");
 document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
 if (btn.dataset.tab === "history") renderHistory();
 if (btn.dataset.tab === "motivation") renderMotivationTab();
 if (btn.dataset.tab === "dashboard") renderDashboardStats();
 });
});

// ---------- Settings ----------
function renderSettingsForm() {
 const settings = loadSettings();
 document.querySelectorAll(".timeFrameOpt").forEach((cb) => {
 cb.checked = settings.timeFrames.includes(cb.value);
 });
 document.getElementById("freqCount").value = settings.freqCount;
 document.getElementById("freqPeriod").value = settings.freqPeriod;
 document.getElementById("geminiApiKey").value = loadGeminiKey();
}

document.getElementById("saveSettings").addEventListener("click", () => {
 const timeFrames = Array.from(document.querySelectorAll(".timeFrameOpt:checked")).map((cb) => cb.value);
 const freqCount = Math.max(1, parseInt(document.getElementById("freqCount").value, 10) || 1);
 const freqPeriod = document.getElementById("freqPeriod").value;
 saveSettings({ timeFrames, freqCount, freqPeriod });
 const msg = document.getElementById("settingsSaved");
 msg.classList.remove("hidden");
 setTimeout(() => msg.classList.add("hidden"), 2000);
 renderTimeFrameHint();
 renderProgress();
});

document.getElementById("saveGeminiKeyBtn").addEventListener("click", () => {
 saveGeminiKey(document.getElementById("geminiApiKey").value.trim());
 const msg = document.getElementById("geminiKeySaved");
 msg.classList.remove("hidden");
 setTimeout(() => msg.classList.add("hidden"), 2000);
});

// ---------- Write tab ----------
function timeFrameLabel(tf) {
 return t(`time${tf}`);
}

function renderTimeFrameHint() {
 const settings = loadSettings();
 const now = currentTimeFrame();
 const text = settings.timeFrames.length && !settings.timeFrames.includes(now)
 ? t("timeFrameHintPreferred", { now: timeFrameLabel(now), prefs: settings.timeFrames.map(timeFrameLabel).join(", ") })
 : t("timeFrameHintGood", { now: timeFrameLabel(now) });
 document.querySelectorAll(".time-frame-hint").forEach((el) => {
 el.textContent = text;
 });
}

function entriesInCurrentPeriod(entries, period) {
 const now = new Date();
 return entries.filter((e) => {
 const d = new Date(e.timestamp);
 if (period === "day") {
 return d.toDateString() === now.toDateString();
 }
 // week: from most recent Sunday
 const startOfWeek = new Date(now);
 startOfWeek.setDate(now.getDate() - now.getDay());
 startOfWeek.setHours(0, 0, 0, 0);
 return d >= startOfWeek;
 });
}

function renderProgress() {
 const settings = loadSettings();
 const entries = loadEntries();
 const count = entriesInCurrentPeriod(entries, settings.freqPeriod).length;
 const target = settings.freqCount;
 const pct = Math.min(100, Math.round((count / target) * 100));
 const period = t(settings.freqPeriod === "day" ? "periodDay" : "periodWeek");
 document.getElementById("progressSummary").textContent = t("progressSummary", { count, target, period });
 document.getElementById("progressFill").style.width = `${pct}%`;
 renderGuestCounter();
}

function renderGuestCounter() {
 const cards = document.querySelectorAll(".guest-counter-card");
 if (getSession()) {
 cards.forEach((card) => card.classList.add("hidden"));
 return;
 }
 const count = Math.min(loadEntries().length, GUEST_ENTRY_LIMIT);
 const pct = Math.round((count / GUEST_ENTRY_LIMIT) * 100);
 const summary = t("guestCounterSummary", { count, limit: GUEST_ENTRY_LIMIT });
 cards.forEach((card) => {
 card.querySelector(".guest-counter-summary").textContent = summary;
 card.querySelector(".guest-counter-fill").style.width = `${pct}%`;
 card.classList.remove("hidden");
 });
}

// ---- Dashboard stats ----
function computeStreak(entries) {
 const days = new Set(entries.map((e) => new Date(e.timestamp).toDateString()));
 let streak = 0;
 const cursor = new Date();
 while (days.has(cursor.toDateString())) {
 streak++;
 cursor.setDate(cursor.getDate() - 1);
 }
 return streak;
}

function computeTopEmotion(entries) {
 if (!entries.length) return null;
 const counts = {};
 entries.forEach((e) => {
 counts[e.emotion] = (counts[e.emotion] || 0) + 1;
 });
 let top = null;
 let max = 0;
 for (const [emotion, count] of Object.entries(counts)) {
 if (count > max) {
 max = count;
 top = emotion;
 }
 }
 return top;
}

function renderDashboardStats() {
 const entries = loadEntries();
 document.getElementById("statTotalEntries").textContent = entries.length;
 document.getElementById("statStreak").textContent = computeStreak(entries);
 const topEmotion = computeTopEmotion(entries);
 document.getElementById("statTopEmotion").textContent = topEmotion ? t(`emotion_${topEmotion}`) : "—";
}

const GUEST_ENTRY_LIMIT = 10;

// Shared by the Dashboard's "Quick Entry" box and the Write tab's "New
// Entry" card so both surfaces support journal-making the same way.
function wireEntryForm(ids) {
 document.getElementById(ids.submitBtn).addEventListener("click", () => {
 const textEl = document.getElementById(ids.textarea);
 const text = textEl.value.trim();
 if (!text) return;

 if (!getSession() && loadEntries().length >= GUEST_ENTRY_LIMIT) {
 document.getElementById("guestLimitDialog").showModal();
 return;
 }

 const { predominant, scores } = detectEmotion(text);
 const entry = {
 id: Date.now().toString(),
 timestamp: new Date().toISOString(),
 timeFrame: currentTimeFrame(),
 text,
 emotion: predominant,
 scores,
 };
 const entries = loadEntries();
 const isFirstEntryEver = entries.length === 0;
 entries.push(entry);
 saveEntries(entries);

 textEl.value = "";
 renderProgress();
 renderDashboardStats();

 document.getElementById(ids.resultCard).classList.remove("hidden");
 document.getElementById(ids.resultEmotion).textContent = t(`emotion_${predominant}`);
 const strategies = t(`strategies_${predominant}`);
 document.getElementById(ids.resultStrategies).innerHTML =
 "<ul>" + strategies.map((s) => `<li>${s}</li>`).join("") + "</ul>";

 maybeShowMonthlyPlanPopup(isFirstEntryEver);
 });
}

wireEntryForm({
 textarea: "dashEntryText", submitBtn: "dashSubmitEntry",
 resultCard: "dashResultCard", resultEmotion: "dashResultEmotion", resultStrategies: "dashResultStrategies",
});

// ---------- Write tab: AI-generated daily reflection (Gemini) ----------
const EMOTION_KEYS_VALID = ["Joy", "Gratitude", "Calm", "Sadness", "Anxiety", "Anger", "Stress", "Neutral"];

function resourceCardHtml(r, favorited) {
 return `<div class="resource-card" data-url="${escapeHtml(r.url)}">
 <button type="button" class="favorite-heart-btn ${favorited ? "active" : ""}" aria-label="${t("favoriteResourceLabel")}" title="${t("favoriteResourceLabel")}">${heartIconSvg(favorited)}</button>
 <h4>${escapeHtml(r.title)}</h4>
 <p>${escapeHtml(r.summary)}</p>
 <a href="${escapeHtml(r.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.url)}</a>
 </div>`;
}

function wireResourceHeartButtons(container) {
 container.querySelectorAll(".resource-card").forEach((card) => {
 const url = card.dataset.url;
 const btn = card.querySelector(".favorite-heart-btn");
 btn.addEventListener("click", () => {
 const title = card.querySelector("h4").textContent;
 const summary = card.querySelector("p").textContent;
 toggleFavoriteResource({ title, summary, url });
 const nowFavorited = isResourceFavorited(url);
 btn.classList.toggle("active", nowFavorited);
 btn.innerHTML = heartIconSvg(nowFavorited);
 if (document.getElementById("tab-motivation").classList.contains("active")) renderMotivationLibrary();
 });
 });
}

function renderEntryResult(entry) {
 document.getElementById("resultCard").classList.remove("hidden");

 const sections = entry.aiSummary || {};
 const sectionsHtml = [
 ["entryMorningLabel", sections.morningSummary],
 ["entryAfternoonLabel", sections.afternoonSummary],
 ["entryNightLabel", sections.nightSummary],
 ]
 .filter(([, s]) => s)
 .map(([labelKey, s]) => `<div class="entry-summary-block"><h3>${t(labelKey)}</h3><p>${escapeHtml(s)}</p></div>`)
 .join("");
 document.getElementById("resultSections").innerHTML = sectionsHtml || `<p class="muted">${t("noSummaryMsg")}</p>`;

 document.getElementById("resultEmotion").textContent = t(`emotion_${entry.emotion}`);
 const strategies = t(`strategies_${entry.emotion}`);
 document.getElementById("resultStrategies").innerHTML =
 "<ul>" + strategies.map((s) => `<li>${s}</li>`).join("") + "</ul>";

 const resourcesEl = document.getElementById("resultResources");
 const listEl = document.getElementById("resultResourcesList");
 if (entry.resources && entry.resources.length) {
 resourcesEl.classList.remove("hidden");
 listEl.innerHTML = entry.resources.map((r) => resourceCardHtml(r, isResourceFavorited(r.url))).join("");
 wireResourceHeartButtons(listEl);
 } else {
 resourcesEl.classList.add("hidden");
 listEl.innerHTML = "";
 }
}

document.getElementById("submitEntry").addEventListener("click", async () => {
 const morningEl = document.getElementById("entryMorningText");
 const afternoonEl = document.getElementById("entryAfternoonText");
 const nightEl = document.getElementById("entryNightText");
 const morning = morningEl.value.trim();
 const afternoon = afternoonEl.value.trim();
 const night = nightEl.value.trim();
 const combined = [morning, afternoon, night].filter(Boolean).join("\n\n");
 if (!combined) return;

 if (!getSession() && loadEntries().length >= GUEST_ENTRY_LIMIT) {
 document.getElementById("guestLimitDialog").showModal();
 return;
 }

 const errEl = document.getElementById("entryAiError");
 const loadingEl = document.getElementById("entryAiLoading");
 errEl.classList.add("hidden");

 const apiKey = loadGeminiKey();
 if (!apiKey) {
 errEl.textContent = t("missingApiKeyMsg");
 errEl.classList.remove("hidden");
 return;
 }

 const btn = document.getElementById("submitEntry");
 btn.disabled = true;
 loadingEl.classList.remove("hidden");

 try {
 const ai = await generateDailySummary(apiKey, { morning, afternoon, night });
 const { predominant: localPredominant, scores } = detectEmotion(combined);
 const emotion = EMOTION_KEYS_VALID.includes(ai.predominantEmotion) ? ai.predominantEmotion : localPredominant;

 let resources = [];
 if (ai.severe) {
 try {
 resources = await generateResources(apiKey, ai.severityReason || "emotional distress");
 } catch (e) {
 resources = [];
 }
 }

 const entry = {
 id: Date.now().toString(),
 timestamp: new Date().toISOString(),
 timeFrame: "Day",
 text: combined,
 morning,
 afternoon,
 night,
 emotion,
 scores,
 aiSummary: {
 morningSummary: ai.morningSummary || "",
 afternoonSummary: ai.afternoonSummary || "",
 nightSummary: ai.nightSummary || "",
 },
 severe: !!ai.severe,
 resources,
 };

 const entries = loadEntries();
 const isFirstEntryEver = entries.length === 0;
 entries.push(entry);
 saveEntries(entries);

 morningEl.value = "";
 afternoonEl.value = "";
 nightEl.value = "";

 renderProgress();
 renderDashboardStats();
 renderEntryResult(entry);
 maybeShowMonthlyPlanPopup(isFirstEntryEver);
 } catch (e) {
 errEl.textContent = t("aiRequestFailedMsg");
 errEl.classList.remove("hidden");
 } finally {
 btn.disabled = false;
 loadingEl.classList.add("hidden");
 }
});

// ---------- History tab ----------
function renderHistory() {
 const entries = loadEntries().slice().sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
 const filter = document.getElementById("filterTimeFrame").value;
 const filtered = filter === "all" ? entries : entries.filter((e) => e.timeFrame === filter);

 // List
 const listEl = document.getElementById("entryList");
 if (filtered.length === 0) {
 listEl.innerHTML = `<p class="muted">${t("noEntriesYet")}</p>`;
 } else {
 listEl.innerHTML = filtered
 .map((e) => {
 const date = new Date(e.timestamp);
 return `<div class="entry-item">
 <div class="entry-meta">
 <span>${date.toLocaleString(localeTag())} · ${timeFrameLabel(e.timeFrame)}</span>
 <span class="emotion-tag">${t(`emotion_${e.emotion}`)}</span>
 </div>
 <div>${escapeHtml(e.text)}</div>
 </div>`;
 })
 .join("");
 }

 // Trend chart (chronological order, oldest first, by emotion intensity = top score count, fallback 1)
 const chronological = filtered.slice().reverse();
 const trendEl = document.getElementById("emotionTrend");
 if (chronological.length === 0) {
 trendEl.innerHTML = `<p class="muted">${t("nothingToChart")}</p>`;
 } else {
 trendEl.innerHTML = chronological
 .map((e) => {
 const intensity = Math.max(1, ...Object.values(e.scores || {}));
 const height = Math.min(100, 20 + intensity * 15);
 const label = `${new Date(e.timestamp).toLocaleDateString(localeTag())} — ${t(`emotion_${e.emotion}`)}`;
 return `<div class="trend-bar" style="height:${height}px" data-label="${escapeHtml(label)}"></div>`;
 })
 .join("");
 }

 renderEmotionLibrary(entries);
}

// ---- Emotion library: browse entries grouped by detected emotion ----
const EMOTION_KEYS = ["Joy", "Gratitude", "Calm", "Sadness", "Anxiety", "Anger", "Stress", "Neutral"];
let activeLibraryEmotion = null;

function renderEmotionLibrary(allEntries) {
 const counts = {};
 EMOTION_KEYS.forEach((k) => (counts[k] = 0));
 allEntries.forEach((e) => {
 if (counts[e.emotion] !== undefined) counts[e.emotion]++;
 });

 const buttonsEl = document.getElementById("emotionLibraryButtons");
 buttonsEl.innerHTML = EMOTION_KEYS.map(
 (k) => `<button type="button" class="emotion-library-btn ${k === activeLibraryEmotion ? "active" : ""}" data-emotion="${k}">${t(`emotion_${k}`)}<span class="count">${counts[k]}</span></button>`
 ).join("");

 buttonsEl.querySelectorAll(".emotion-library-btn").forEach((btn) => {
 btn.addEventListener("click", () => {
 activeLibraryEmotion = activeLibraryEmotion === btn.dataset.emotion ? null : btn.dataset.emotion;
 renderHistory();
 });
 });

 const resultsEl = document.getElementById("emotionLibraryResults");
 if (!activeLibraryEmotion) {
 resultsEl.innerHTML = "";
 return;
 }
 const matches = allEntries.filter((e) => e.emotion === activeLibraryEmotion);
 if (matches.length === 0) {
 resultsEl.innerHTML = `<p class="muted">${t("noEntriesYet")}</p>`;
 return;
 }
 resultsEl.innerHTML = matches
 .map(
 (e) => `<div class="entry-item">
 <div class="entry-meta">
 <span>${new Date(e.timestamp).toLocaleString(localeTag())} · ${timeFrameLabel(e.timeFrame)}</span>
 <span class="emotion-tag">${t(`emotion_${e.emotion}`)}</span>
 </div>
 <div>${escapeHtml(e.text)}</div>
 </div>`
 )
 .join("");
}

document.getElementById("filterTimeFrame").addEventListener("change", renderHistory);

// ---------- Motivation tab ----------
const MOTIVATION_QUOTES = [
 { text: "The secret of getting ahead is getting started.", author: "Mark Twain" },
 { text: "It does not matter how slowly you go as long as you do not stop.", author: "Confucius" },
 { text: "Out of difficulties grow miracles.", author: "Jean de La Bruyère" },
 { text: "What lies behind us and what lies before us are tiny matters compared to what lies within us.", author: "Ralph Waldo Emerson" },
 { text: "You are never too old to set another goal or to dream a new dream.", author: "C.S. Lewis" },
 { text: "Fall seven times, stand up eight.", author: "Japanese Proverb" },
 { text: "The only way out is through.", author: "Robert Frost" },
 { text: "Small steps every day add up to big change.", author: "Unknown" },
 { text: "Your present circumstances don't determine where you can go; they merely determine where you start.", author: "Nido Qubein" },
 { text: "Progress, not perfection.", author: "Unknown" },
 { text: "Be patient with yourself. Self-growth is tender; it's holy ground.", author: "Stephen Covey" },
 { text: "Every storm runs out of rain.", author: "Maya Angelou" },
 { text: "You don't have to see the whole staircase, just take the first step.", author: "Martin Luther King Jr." },
 { text: "Difficult roads often lead to beautiful destinations.", author: "Unknown" },
 { text: "What you get by achieving your goals is not as important as what you become by achieving your goals.", author: "Zig Ziglar" },
];

function renderMotivationTab() {
 const quote = MOTIVATION_QUOTES[Math.floor(Math.random() * MOTIVATION_QUOTES.length)];
 document.getElementById("motivationQuoteText").textContent = `“${quote.text}”`;
 document.getElementById("motivationQuoteAuthor").textContent = `— ${quote.author}`;

 const tipsList = t("motivationTips");
 document.getElementById("motivationTipsList").innerHTML = tipsList.map((tip) => `<li>${tip}</li>`).join("");

 const resourcesList = t("motivationResources");
 document.getElementById("motivationResourcesList").innerHTML = resourcesList.map((r) => `<li>${r}</li>`).join("");

 renderMotivationLibrary();
}

function renderMotivationLibrary() {
 const list = loadFavoriteResources();
 const el = document.getElementById("motivationLibraryList");
 if (!list.length) {
 el.innerHTML = `<p class="muted">${t("noFavoritesMsg")}</p>`;
 return;
 }
 el.innerHTML = list.map((r) => resourceCardHtml(r, true)).join("");
 el.querySelectorAll(".resource-card").forEach((card) => {
 const url = card.dataset.url;
 card.querySelector(".favorite-heart-btn").addEventListener("click", () => {
 saveFavoriteResources(loadFavoriteResources().filter((r) => r.url !== url));
 renderMotivationLibrary();
 });
 });
}

document.getElementById("newQuoteBtn").addEventListener("click", () => {
 const quote = MOTIVATION_QUOTES[Math.floor(Math.random() * MOTIVATION_QUOTES.length)];
 document.getElementById("motivationQuoteText").textContent = `“${quote.text}”`;
 document.getElementById("motivationQuoteAuthor").textContent = `— ${quote.author}`;
});

// ====================================================================
// Insight: open-ended stress-response scenarios + reflective summary.
// NOTE: this reuses the same local, keyword-based emotion detector used
// for journal entries — it's a reflective mirror, not a validated
// psychometric instrument. Curated set now; structured so more scenarios
// can be appended later without changing any of the logic below.
// ====================================================================
const DECISION_SCENARIOS = [
 { category: "Job", text: "Your manager assigns you a project with an unrealistic deadline. How do you respond?" },
 { category: "Job", text: "A coworker takes credit for your idea in a team meeting. What do you do?" },
 { category: "Job", text: "You're passed over for a promotion you expected to get. How do you handle it?" },
 { category: "Job", text: "Your workload has doubled but your team hasn't grown. How do you cope?" },
 { category: "Job", text: "You make a costly mistake at work that your boss notices. What's your next move?" },
 { category: "Family", text: "A family member criticizes a major life decision you made. How do you respond?" },
 { category: "Family", text: "You're caught in the middle of a disagreement between two relatives. What do you do?" },
 { category: "Family", text: "A parent or sibling repeatedly asks you for financial help. How do you handle it?" },
 { category: "Family", text: "Your family expects you to attend an event you really don't want to go to. What's your approach?" },
 { category: "Family", text: "You and a family member have very different views on how to handle a shared responsibility. How do you navigate it?" },
 { category: "School", text: "You receive a much lower grade than you expected on something you worked hard on. How do you react?" },
 { category: "School", text: "A group project partner isn't contributing their share of the work. What do you do?" },
 { category: "School", text: "You have three major deadlines landing in the same week. How do you manage it?" },
 { category: "School", text: "A teacher or professor corrects you in front of the class. How do you respond?" },
 { category: "School", text: "You realize you've fallen behind in a class you need to pass. What's your plan?" },
 { category: "Friends", text: "A close friend cancels plans on you at the last minute, again. How do you handle it?" },
 { category: "Friends", text: "You find out a friend has been talking about you behind your back. What do you do?" },
 { category: "Friends", text: "Two of your friends are in a conflict and both want you to take their side. How do you respond?" },
 { category: "Friends", text: "A friend borrows something valuable from you and damages it. How do you handle the conversation?" },
 { category: "Friends", text: "You feel like you're putting more effort into a friendship than the other person. What's your next step?" },
 { category: "Marriage", text: "You and your spouse disagree on a major financial decision. How do you work through it?" },
 { category: "Marriage", text: "Your partner forgets an important date that mattered to you. How do you address it?" },
 { category: "Marriage", text: "You and your spouse have different parenting approaches with your kids. How do you find common ground?" },
 { category: "Marriage", text: "Your partner's family makes a comment that hurts your feelings. How do you handle it in the moment?" },
 { category: "Marriage", text: "You and your spouse have grown distant due to busy schedules. What do you do about it?" },
];

let insightOrder = [];
let insightIndex = 0;
let insightResponses = [];

function shuffledScenarios() {
 const arr = DECISION_SCENARIOS.map((s, i) => ({ ...s, id: i }));
 for (let i = arr.length - 1; i > 0; i--) {
 const j = Math.floor(Math.random() * (i + 1));
 [arr[i], arr[j]] = [arr[j], arr[i]];
 }
 return arr;
}

function startInsightTest() {
 insightOrder = shuffledScenarios();
 insightIndex = 0;
 insightResponses = [];
 document.getElementById("insightIntroCard").classList.add("hidden");
 document.getElementById("insightSummaryCard").classList.add("hidden");
 document.getElementById("insightQuizCard").classList.remove("hidden");
 renderInsightScenario();
}

function renderInsightScenario() {
 const scenario = insightOrder[insightIndex];
 document.getElementById("insightProgress").textContent = `${insightIndex + 1} / ${insightOrder.length}`;
 document.getElementById("insightCategory").textContent = scenario.category;
 document.getElementById("insightScenarioText").textContent = scenario.text;
 document.getElementById("insightResponseInput").value = "";
 document.getElementById("insightNextBtn").textContent =
 insightIndex === insightOrder.length - 1 ? t("finishBtn") : t("nextBtn");
}

document.getElementById("startInsightBtn").addEventListener("click", startInsightTest);
document.getElementById("retakeInsightBtn").addEventListener("click", startInsightTest);

document.getElementById("insightNextBtn").addEventListener("click", () => {
 const text = document.getElementById("insightResponseInput").value.trim();
 const scenario = insightOrder[insightIndex];
 if (text) {
 const { predominant } = detectEmotion(text);
 insightResponses.push({ category: scenario.category, text, emotion: predominant });
 }

 if (insightIndex < insightOrder.length - 1) {
 insightIndex++;
 renderInsightScenario();
 } else {
 document.getElementById("insightQuizCard").classList.add("hidden");
 renderInsightSummary();
 }
});

function renderInsightSummary() {
 const summaryEl = document.getElementById("insightSummaryContent");
 if (insightResponses.length === 0) {
 summaryEl.innerHTML = `<p class="muted">${t("insightNoResponses")}</p>`;
 document.getElementById("insightSummaryCard").classList.remove("hidden");
 return;
 }

 const emotionCounts = {};
 const categoryEmotionCounts = {};
 let totalLength = 0;
 insightResponses.forEach((r) => {
 emotionCounts[r.emotion] = (emotionCounts[r.emotion] || 0) + 1;
 categoryEmotionCounts[r.category] = categoryEmotionCounts[r.category] || {};
 categoryEmotionCounts[r.category][r.emotion] = (categoryEmotionCounts[r.category][r.emotion] || 0) + 1;
 totalLength += r.text.length;
 });

 const topEmotion = Object.entries(emotionCounts).sort((a, b) => b[1] - a[1])[0][0];
 const avgLength = Math.round(totalLength / insightResponses.length);

 const categoryLines = Object.entries(categoryEmotionCounts)
 .map(([category, counts]) => {
 const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
 return `<div class="insight-summary-stat"><span>${escapeHtml(category)}</span><span class="value">${t(`emotion_${top}`)}</span></div>`;
 })
 .join("");

 summaryEl.innerHTML = `
 <div class="insight-summary-stat"><span>${t("insightScenariosAnswered")}</span><span class="value">${insightResponses.length}</span></div>
 <div class="insight-summary-stat"><span>${t("insightTopTone")}</span><span class="value">${t(`emotion_${topEmotion}`)}</span></div>
 <div class="insight-summary-stat"><span>${t("insightAvgLength")}</span><span class="value">${avgLength}</span></div>
 <h3 class="insight-category" style="margin-top:1rem;">${t("insightByCategory")}</h3>
 ${categoryLines}
 `;
 document.getElementById("insightSummaryCard").classList.remove("hidden");
}

function escapeHtml(str) {
 const div = document.createElement("div");
 div.textContent = str;
 return div.innerHTML;
}

// ====================================================================
// Languages: dropdown list (flag + native name) and translation dicts
// ====================================================================
// Curated set of major world languages for the picker. Only the ones in
// TRANSLATIONS have real UI translations; everything else falls back to
// English text but is still selectable (and remembered).
// The first 7 have full hand-written translations (see TRANSLATIONS below).
// The rest are still selectable — flags for every internationally recognized
// language — but fall back to English text until translated.
const LANGUAGES = [
 { code: "en", flag: "🇺🇸", name: "English" },
 { code: "es", flag: "🇪🇸", name: "Español" },
 { code: "ru", flag: "🇷🇺", name: "Русский" },
 { code: "ja", flag: "🇯🇵", name: "日本語" },
 { code: "ko", flag: "🇰🇷", name: "한국어" },
 { code: "ar", flag: "🇸🇦", name: "العربية" },
 { code: "pt", flag: "🇵🇹", name: "Português" },
 { code: "de", flag: "🇩🇪", name: "Deutsch" },
 { code: "fr", flag: "🇫🇷", name: "Français" },
 { code: "it", flag: "🇮🇹", name: "Italiano" },
 { code: "pl", flag: "🇵🇱", name: "Polski" },
 { code: "zh", flag: "🇨🇳", name: "中文" },
];

const RTL_LANGS = ["ar"];

const TRANSLATIONS = {
 en: {
 appTitle: "Channel You", langBtnLabel: "Language", themeBtnLabel: "Theme",
 themeLight: "Light", themeDark: "Dark", themeInvert: "Photonegative", themeMulticolor: "Multi-color",
 signUpBtn: "Sign Up", logInBtn: "Log In", logOutBtn: "Log Out",
 tabDashboard: "Dashboard", tabWrite: "Write", tabHistory: "History & Reflection", tabSettings: "Settings",
 dashboardWelcome: "Welcome back", dashboardSubtitle: "A quick look at your journaling, and a cosmic little space to write.",
 statTotalEntries: "Total Entries", statStreak: "Day Streak", statTopEmotion: "Top Emotion",
 quickEntryTitle: "Quick Entry", tabCommunity: "Community", communityTitle: "Community",
 communityDesc: "A local demo space to chat — these are sample companions on this device, not real people on other installs.",
 messagePlaceholder: "Type a message...", sendBtn: "Send", noMessagesYet: "No messages yet — say hi!",
 captionToggleLabel: "Show live captions while speaking (for deaf/hard-of-hearing users)",
 progressTitle: "Today's Progress", newEntryTitle: "New Entry",
 entryPlaceholder: "How are you feeling? What happened today?", saveEntryBtn: "Save Entry",
 entryAiDesc: "Write about your day in any sections that apply. An AI assistant will read your words and reflect them back to you.",
 entryMorningLabel: "Morning", entryMorningPlaceholder: "How did your morning go?",
 entryAfternoonLabel: "Afternoon", entryAfternoonPlaceholder: "How was your afternoon?",
 entryNightLabel: "Night", entryNightPlaceholder: "How did the night wind down?",
 generateReflectionBtn: "Generate Reflection", aiLoadingMsg: "Reflecting on your day…",
 missingApiKeyMsg: "Add a Gemini API key in Settings to generate AI reflections.",
 aiRequestFailedMsg: "Something went wrong reaching the AI assistant. Please try again.",
 noSummaryMsg: "Nothing to summarize yet.",
 aiResourcesTitle: "Resources that might help", aiResourcesDisclaimer: "AI-suggested, not a substitute for professional support.",
 favoriteResourceLabel: "Favorite this resource", noFavoritesMsg: "You haven't favorited any resources yet.",
 reflectionTitle: "Reflection on this entry", predominantLabel: "Predominant emotion detected:",
 filterTitle: "Filter", timeOfDayLabel: "Time of day:",
 timeAll: "All", timeMorning: "Morning", timeAfternoon: "Afternoon", timeEvening: "Evening", timeNight: "Night", timeDay: "Full Day",
 emotionTrendTitle: "Emotion Trend", allEntriesTitle: "All Entries",
 emotionLibraryTitle: "Emotion Library", emotionLibraryDesc: "Browse your past entries grouped by the emotion detected in them.",
 noEntriesYet: "No entries yet.", nothingToChart: "Nothing to chart yet.",
 tabMotivation: "Motivation", motivationQuoteTitle: "Daily Motivation", newQuoteBtn: "New Quote",
 motivationTipsTitle: "Helpful Tips", motivationResourcesTitle: "Keep Growing",
 motivationResourcesDesc: "A few gentle ideas for building momentum, whenever you need a nudge.",
 motivationLibraryTitle: "My Library", motivationLibraryDesc: "Resources you've favorited from your AI reflections.",
 motivationTips: [
 "Start with one small task — momentum builds from action, not the other way around.",
 "Celebrate small wins, not just the big ones.",
 "Move your body for a few minutes — it shifts your mood more than you'd expect.",
 "Reach out to one person you trust today.",
 "Write down three things you're grateful for.",
 "Break big goals into the smallest possible next step.",
 "Rest is productive too — don't skip it.",
 ],
 motivationResources: [
 "Revisit an old entry and notice how far you've come.",
 "Set one small, specific goal for this week.",
 "Try a new hobby for just 15 minutes.",
 "Read or listen to something that inspires you.",
 "Plan a small reward for finishing something hard.",
 "Check your Dashboard streak — consistency beats intensity.",
 ],
 tabInsight: "Insight", insightTitle: "Decision Insight",
 insightIntro: "Answer a series of open-ended scenarios about job, family, school, friends, and marriage — however you'd genuinely respond. When you're done, you'll get a reflective summary of the emotional tone in your answers. This isn't a clinical personality test, just a mirror for self-reflection.",
 startInsightBtn: "Start", insightResponsePlaceholder: "How would you respond?",
 nextBtn: "Next", finishBtn: "Finish", retakeInsightBtn: "Retake",
 insightSummaryTitle: "Your Summary", insightNoResponses: "No responses recorded.",
 insightScenariosAnswered: "Scenarios Answered", insightTopTone: "Most Common Emotional Tone",
 insightAvgLength: "Average Response Length (characters)", insightByCategory: "By Category",
 prefTimeFrameTitle: "Preferred Time Frame(s)",
 prefTimeFrameDesc: "Choose when during the day you'd like to be prompted to journal.",
 writingFreqTitle: "Writing Frequency", writingFreqDesc: "How many entries would you like to write?",
 perDay: "per day", perWeek: "per week", saveSettingsBtn: "Save Settings", settingsSavedMsg: "Settings saved.",
 signupTitle: "Create your account", loginTitle: "Log in",
 lblUsername: "Username", lblPassword: "Password", lblConfirmPassword: "Confirm Password", lblAge: "Age",
 lblGender: "Gender", lblLocation: "Location", optionalTag: "(optional)", locationPlaceholder: "City, Country",
 genderPreferNot: "Prefer not to say", genderFemale: "Female", genderMale: "Male", genderNonBinary: "Non-binary",
 interestsLegend: "Natural interests",
 interestReading: "Reading", interestSports: "Sports", interestMusic: "Music", interestArt: "Art",
 interestTravel: "Travel", interestCooking: "Cooking", interestGaming: "Gaming", interestNature: "Nature",
 interestTechnology: "Technology", interestFitness: "Fitness", interestWriting: "Writing", interestMovies: "Movies/TV",
 cancelBtn: "Cancel", createAccountBtn: "Create Account", continueBtn: "Continue",
 youthPreview: "You'll be registered with a Youth profile.", adultPreview: "You'll be registered with an Adult profile.",
 errUsernameAgeRequired: "Username and age are required.", errUsernameTaken: "That username is already taken.",
 errPasswordTooShort: "Password must be at least 4 characters.", errPasswordsMismatch: "Passwords do not match.",
 errLoginIncorrect: "Incorrect username or password.",
 welcomeText: "Hi, {username} ({status})", youthLabel: "youth", adultLabel: "adult",
 tfaTitle: "Verify it's you", tfaInstructions: "Tap the numbers in order from least to greatest.",
 tfaWordInstructions: "Select the word that belongs to the stated category.",
 tfaCategoryPrompt: "Which of these is a(n) {category}?",
 tfaErrorMsg: "That's not quite right — here's a new code. Try again.", tfaVerifiedBtn: "Verified — Continue",
 tfaCodeInstructions: "Type the code shown below exactly as it appears.", tfaCodePlaceholder: "Type the code here", tfaVerifyBtn: "Verify",
 calendarCardTitle: "Journal Calendar", calendarCardDesc: "Pick specific days throughout the year you want to dedicate to journaling.",
 aiSettingsTitle: "AI Reflections",
 aiSettingsDesc: "Add your own Google Gemini API key to enable AI-generated daily summaries and resource suggestions. Your key is stored only in this browser, never sent anywhere but Google's API.",
 lblGeminiKey: "Gemini API Key", geminiKeyPlaceholder: "Paste your API key", saveKeyBtn: "Save Key", keySavedMsg: "API key saved.",
 calendarBtn: "Select Journal Days", calendarDialogTitle: "Plan Your Journal Days",
 calendarDialogDesc: "Click any day to mark it as a day you'd like to dedicate to journaling. Click again to unmark.",
 closeBtn: "Close", plannedSummary: "{count} day(s) planned this month",
 monthlyPlanTitle: "Your Monthly Journaling Plan",
 monthlyPlanIntro: "Congratulations on your first entry! Your monthly plan starts today, {date}. Want to map out more days this month?",
 monthlyPlanCta: "Choose My Days", gotItBtn: "Got it",
 searchDialogTitle: "Search Your Entries", searchPlaceholder: "Search by keyword...",
 searchNoResults: "No entries match your search.",
 guestLimitTitle: "Save Your Progress",
 guestLimitMessage: "You've reached the 10-entry limit for guests. Create an account or log in to keep saving your reflections.",
 notNowBtn: "Not Now",
 profileTitle: "My Profile", profileUsernameLabel: "Username", profileSurveyTitle: "Survey Results",
 profileNoSurvey: "No survey on file for this account.",
 profilePasswordTitle: "Password", changePasswordBtn: "Change Password",
 currentPasswordLabel: "Current Password", newPasswordLabel: "New Password",
 confirmNewPasswordLabel: "Confirm New Password", savePasswordBtn: "Save Password",
 passwordChangedMsg: "Password updated.",
 errCurrentPasswordIncorrect: "Current password is incorrect.",
 errNewPasswordMismatch: "New passwords do not match.",
 errNewPasswordTooShort: "New password must be at least 4 characters.",
 surveyAnswerYes: "Yes", surveyAnswerNo: "No",
 profilePictureLabel: "Profile Picture", uploadPhotoBtn: "Upload Photo",
 errAvatarTooLarge: "Please choose an image smaller than 2MB.",
 homeTaglineDark: "Track your moods. Reflect on your days. Navigate your universe at your own pace.",
 homeTaglineLight: "Already journaling with us? Welcome back.",
 continueAsGuest: "Continue as Guest",
 lightModeBtn: "Light", darkModeBtn: "Dark",
 musicOnBtn: "Stop Music", musicOffBtn: "Play Music",
 readAloudBtn: "Read Aloud", stopReadingBtn: "Stop Reading",
 surveyTitle: "A Few Quick Questions",
 surveyDisclaimer: "This isn't a clinical assessment, and your answers stay private on this device. They just help tailor the app to you. If you're in crisis, please reach out to a mental health professional or local emergency services.",
 surveyHint: "Please answer every question before continuing.",
 surveyCompleteBtn: "Complete",
 surveyYes: "Yes", surveyNo: "No",
 surveyQuestions: [
 { type: "yesno", text: "Do you generally feel satisfied with your overall well-being right now?" },
 { type: "yesno", text: "Have you ever sought support from a mental health professional (therapist, counselor, etc.)?" },
 { type: "yesno", text: "Do you feel like you have people you can turn to when you're struggling?" },
 { type: "yesno", text: "Do you often feel overwhelmed by your emotions?" },
 { type: "yesno", text: "Have you ever gone through an experience you would describe as traumatic?" },
 { type: "yesno", text: "Do you feel you have healthy ways to cope with stress?" },
 { type: "yesno", text: "Do you sometimes experience symptoms like trouble sleeping, racing thoughts, or flashbacks connected to a past event?" },
 { type: "yesno", text: "Do you regularly spend time on a hobby or activity you genuinely enjoy?" },
 { type: "yesno", text: "Would you say creative activities (art, music, writing, crafts, etc.) play a meaningful role in your life?" },
 { type: "yesno", text: "Would you like this app to occasionally suggest self-care tips based on your reflections?" },
 { type: "text", text: "What's something you enjoy doing in your free time?" },
 { type: "text", text: "Is there anything else about how you've been feeling lately that you'd like to share?" },
 ],
 progressSummary: "{count} of {target} entries written this {period}.", periodDay: "day", periodWeek: "week",
 guestCounterTitle: "Free Entries", guestCounterSummary: "{count} of {limit} free entries used. Sign up to keep saving after that.",
 resetConfirmTitle: "Fresh Start",
 resetConfirmMessage: "This journal has a new look. Would you like to clear entries written before this update, or keep them?",
 resetConfirmKeepBtn: "Keep My Entries", resetConfirmClearBtn: "Clear Entries",
 timeFrameHintPreferred: "Right now is {now}. Your preferred time(s) to journal: {prefs}.",
 timeFrameHintGood: "Right now is {now} — a good time to write, based on your preferences.",
 emotion_Joy: "Joy", emotion_Gratitude: "Gratitude", emotion_Calm: "Calm", emotion_Sadness: "Sadness",
 emotion_Anxiety: "Anxiety", emotion_Anger: "Anger", emotion_Stress: "Stress", emotion_Neutral: "Neutral",
 strategies_Joy: [
 "Write down what specifically made this moment good, so you can recreate it.",
 "Share this feeling with someone close to you.",
 "Savor it for a minute before moving to the next task.",
 ],
 strategies_Gratitude: [
 "Add one item to a running gratitude list you keep alongside this journal.",
 "Tell the person involved that you appreciate them.",
 "Notice how this feeling affects your body — name it, so you recognize it again.",
 ],
 strategies_Calm: [
 "Note what conditions led to this calm — protect that routine.",
 "Use this steady moment to plan something you've been putting off.",
 "A few minutes of slow breathing can extend this state.",
 ],
 strategies_Sadness: [
 "Allow the feeling without judging it — sadness is information, not a flaw.",
 "Reach out to one person you trust, even with a short message.",
 "Do one small, gentle thing for yourself today (a walk, tea, rest).",
 "If this persists most days for two weeks or more, consider talking to a professional.",
 ],
 strategies_Anxiety: [
 "Try the 5-4-3-2-1 grounding exercise: 5 things you see, 4 you hear, 3 you feel, 2 you smell, 1 you taste.",
 "Write down the specific worry, then one small action you can take about it.",
 "Box breathing: inhale 4s, hold 4s, exhale 4s, hold 4s, repeat for 2 minutes.",
 "Limit late-night scrolling/news if it's fueling the worry.",
 ],
 strategies_Anger: [
 "Pause before responding to whatever triggered this — 10 slow breaths first.",
 "Write the unfiltered version privately here, then a calmer version you'd actually say.",
 "Physical release helps: a brisk walk or some stretching before deciding what to do next.",
 ],
 strategies_Stress: [
 "Pick the single most urgent task and ignore the rest for the next hour.",
 "Take a 5-minute break away from screens.",
 "Write down everything on your mind, then sort into 'today', 'later', and 'not mine to carry'.",
 "Check your sleep the last two nights — fatigue amplifies stress.",
 ],
 strategies_Neutral: [
 "No strong emotion detected — that's perfectly fine. Try adding a bit more detail next time for richer reflection.",
 "Reflect on one specific moment from today, good or bad, and how it felt.",
 ],
 },

 ko: {
 appTitle: "너의 채널", langBtnLabel: "언어", themeBtnLabel: "테마",
 themeLight: "라이트", themeDark: "다크", themeInvert: "네거티브", themeMulticolor: "멀티컬러",
 signUpBtn: "가입하기", logInBtn: "로그인", logOutBtn: "로그아웃",
 tabDashboard: "대시보드", tabWrite: "작성", tabHistory: "기록 및 회고", tabSettings: "설정",
 dashboardWelcome: "다시 오신 것을 환영합니다", dashboardSubtitle: "기록 현황을 한눈에 보고, 아늑하게 글을 써보세요.",
 statTotalEntries: "전체 항목", statStreak: "연속 기록일", statTopEmotion: "주요 감정",
 quickEntryTitle: "빠른 기록", tabCommunity: "커뮤니티", communityTitle: "커뮤니티",
 communityDesc: "이 기기에서만 동작하는 데모 채팅 공간입니다 — 다른 사용자의 실제 설치본과 연결되지 않는 샘플 동료들입니다.",
 messagePlaceholder: "메시지를 입력하세요...", sendBtn: "보내기", noMessagesYet: "아직 메시지가 없어요 — 인사해보세요!",
 captionToggleLabel: "말하는 동안 실시간 자막 표시 (청각 장애인을 위한 기능)",
 progressTitle: "오늘의 진행 상황", newEntryTitle: "새 기록",
 entryPlaceholder: "기분이 어떠세요? 오늘 무슨 일이 있었나요?", saveEntryBtn: "기록 저장",
 entryAiDesc: "해당하는 부분에 하루를 적어보세요. AI 어시스턴트가 당신의 글을 읽고 반영해 드립니다.",
 entryMorningLabel: "아침", entryMorningPlaceholder: "아침은 어떻게 보내셨나요?",
 entryAfternoonLabel: "오후", entryAfternoonPlaceholder: "오후는 어땠나요?",
 entryNightLabel: "밤", entryNightPlaceholder: "밤은 어떻게 마무리되었나요?",
 generateReflectionBtn: "회고 생성", aiLoadingMsg: "하루를 되돌아보는 중…",
 missingApiKeyMsg: "설정에서 Gemini API 키를 추가하면 AI 회고를 생성할 수 있습니다.",
 aiRequestFailedMsg: "AI 어시스턴트에 연결하는 중 문제가 발생했습니다. 다시 시도해 주세요.",
 noSummaryMsg: "아직 요약할 내용이 없습니다.",
 aiResourcesTitle: "도움이 될 수 있는 자료", aiResourcesDisclaimer: "AI가 제안한 내용이며 전문가의 도움을 대체하지 않습니다.",
 favoriteResourceLabel: "이 자료 즐겨찾기", noFavoritesMsg: "아직 즐겨찾기한 자료가 없습니다.",
 reflectionTitle: "이 기록에 대한 회고", predominantLabel: "감지된 주요 감정:",
 filterTitle: "필터", timeOfDayLabel: "시간대:",
 timeAll: "전체", timeMorning: "아침", timeAfternoon: "오후", timeEvening: "저녁", timeNight: "밤", timeDay: "하루 전체",
 emotionTrendTitle: "감정 추세", allEntriesTitle: "모든 기록",
 emotionLibraryTitle: "감정 보관함", emotionLibraryDesc: "감지된 감정별로 지난 기록을 모아서 살펴보세요.",
 noEntriesYet: "아직 기록이 없습니다.", nothingToChart: "표시할 데이터가 아직 없습니다.",
 prefTimeFrameTitle: "선호하는 시간대",
 prefTimeFrameDesc: "하루 중 언제 기록 알림을 받고 싶은지 선택하세요.",
 writingFreqTitle: "작성 빈도", writingFreqDesc: "얼마나 자주 기록하고 싶으신가요?",
 perDay: "하루에", perWeek: "일주일에", saveSettingsBtn: "설정 저장", settingsSavedMsg: "설정이 저장되었습니다.",
 signupTitle: "계정 만들기", loginTitle: "로그인",
 lblUsername: "사용자 이름", lblPassword: "비밀번호", lblConfirmPassword: "비밀번호 확인", lblAge: "나이",
 lblGender: "성별", lblLocation: "위치", optionalTag: "(선택)", locationPlaceholder: "도시, 국가",
 genderPreferNot: "응답하지 않음", genderFemale: "여성", genderMale: "남성", genderNonBinary: "논바이너리",
 interestsLegend: "자연스러운 관심사",
 interestReading: "독서", interestSports: "스포츠", interestMusic: "음악", interestArt: "미술",
 interestTravel: "여행", interestCooking: "요리", interestGaming: "게임", interestNature: "자연",
 interestTechnology: "기술", interestFitness: "피트니스", interestWriting: "글쓰기", interestMovies: "영화/TV",
 cancelBtn: "취소", createAccountBtn: "계정 생성", continueBtn: "계속",
 youthPreview: "청소년 프로필로 등록됩니다.", adultPreview: "성인 프로필로 등록됩니다.",
 errUsernameAgeRequired: "사용자 이름과 나이는 필수입니다.", errUsernameTaken: "이미 사용 중인 사용자 이름입니다.",
 errPasswordTooShort: "비밀번호는 4자 이상이어야 합니다.", errPasswordsMismatch: "비밀번호가 일치하지 않습니다.",
 errLoginIncorrect: "사용자 이름 또는 비밀번호가 올바르지 않습니다.",
 welcomeText: "안녕하세요, {username}님 ({status})", youthLabel: "청소년", adultLabel: "성인",
 tfaTitle: "본인 확인", tfaInstructions: "숫자를 작은 것부터 큰 순서로 누르세요.",
 tfaWordInstructions: "제시된 범주에 속하는 단어를 선택하세요.",
 tfaCategoryPrompt: "다음 중 {category}에 속하는 것은?",
 tfaErrorMsg: "맞지 않습니다 — 새로운 코드입니다. 다시 시도하세요.", tfaVerifiedBtn: "확인됨 — 계속",
 tfaCodeInstructions: "아래에 표시된 코드를 그대로 입력하세요.", tfaCodePlaceholder: "여기에 코드를 입력하세요", tfaVerifyBtn: "확인",
 aiSettingsTitle: "AI 회고",
 aiSettingsDesc: "본인의 Google Gemini API 키를 추가하면 AI가 생성한 일일 요약과 자료 추천을 이용할 수 있습니다. 키는 이 브라우저에만 저장되며 Google API 외에는 전송되지 않습니다.",
 lblGeminiKey: "Gemini API 키", geminiKeyPlaceholder: "API 키를 붙여넣으세요", saveKeyBtn: "키 저장", keySavedMsg: "API 키가 저장되었습니다.",
 calendarCardTitle: "기록 캘린더", calendarCardDesc: "1년 중 기록에 전념하고 싶은 특정 날짜를 선택하세요.",
 calendarBtn: "기록 날짜 선택", calendarDialogTitle: "기록 날짜 계획하기",
 calendarDialogDesc: "날짜를 클릭하면 기록하고 싶은 날로 표시됩니다. 다시 클릭하면 표시가 해제됩니다.",
 closeBtn: "닫기", plannedSummary: "이번 달 {count}일 계획됨",
 monthlyPlanTitle: "나의 월간 기록 계획",
 monthlyPlanIntro: "첫 기록을 작성하신 것을 축하합니다! 월간 계획이 오늘({date})부터 시작됩니다. 이번 달에 더 많은 날을 계획하시겠어요?",
 monthlyPlanCta: "날짜 선택하기", gotItBtn: "확인했습니다",
 searchDialogTitle: "기록 검색", searchPlaceholder: "키워드로 검색...",
 searchNoResults: "검색과 일치하는 기록이 없습니다.",
 guestLimitTitle: "진행 상황 저장하기",
 guestLimitMessage: "게스트 한도인 10개의 기록에 도달했습니다. 계속해서 기록을 저장하려면 계정을 만들거나 로그인하세요.",
 notNowBtn: "나중에",
 profileTitle: "내 프로필", profileUsernameLabel: "사용자 이름", profileSurveyTitle: "설문 결과",
 profileNoSurvey: "이 계정에 저장된 설문이 없습니다.",
 profilePasswordTitle: "비밀번호", changePasswordBtn: "비밀번호 변경",
 currentPasswordLabel: "현재 비밀번호", newPasswordLabel: "새 비밀번호",
 confirmNewPasswordLabel: "새 비밀번호 확인", savePasswordBtn: "비밀번호 저장",
 passwordChangedMsg: "비밀번호가 변경되었습니다.",
 errCurrentPasswordIncorrect: "현재 비밀번호가 올바르지 않습니다.",
 errNewPasswordMismatch: "새 비밀번호가 일치하지 않습니다.",
 errNewPasswordTooShort: "새 비밀번호는 4자 이상이어야 합니다.",
 surveyAnswerYes: "예", surveyAnswerNo: "아니요",
 profilePictureLabel: "프로필 사진", uploadPhotoBtn: "사진 업로드",
 errAvatarTooLarge: "2MB보다 작은 이미지를 선택해주세요.",
 homeTaglineDark: "기분을 기록하고, 하루를 돌아보고, 자신만의 속도로 우주를 탐험하세요.",
 homeTaglineLight: "이미 저희와 함께 기록하고 계신가요? 다시 오신 것을 환영합니다.",
 continueAsGuest: "게스트로 계속하기",
 lightModeBtn: "라이트", darkModeBtn: "다크",
 musicOnBtn: "음악 정지", musicOffBtn: "음악 재생",
 readAloudBtn: "소리로 듣기", stopReadingBtn: "읽기 중지",
 progressSummary: "이번 {period}에 {target}개 중 {count}개 작성함.", periodDay: "일", periodWeek: "주",
 guestCounterTitle: "무료 항목", guestCounterSummary: "무료 항목 {limit}개 중 {count}개 사용함. 계속 저장하려면 가입하세요.",
 resetConfirmTitle: "새로운 시작",
 resetConfirmMessage: "저널이 새로운 모습으로 업데이트되었습니다. 이전 항목을 삭제할까요, 아니면 유지할까요?",
 resetConfirmKeepBtn: "항목 유지하기", resetConfirmClearBtn: "항목 삭제하기",
 timeFrameHintPreferred: "지금은 {now}입니다. 선호하는 작성 시간: {prefs}.",
 timeFrameHintGood: "지금은 {now}입니다 — 설정하신 선호도에 따르면 글을 쓰기 좋은 시간입니다.",
 emotion_Joy: "기쁨", emotion_Gratitude: "감사", emotion_Calm: "평온", emotion_Sadness: "슬픔",
 emotion_Anxiety: "불안", emotion_Anger: "분노", emotion_Stress: "스트레스", emotion_Neutral: "중립",
 strategies_Joy: [
 "이 순간을 좋게 만든 구체적인 이유를 적어두면 다시 재현할 수 있어요.",
 "이 감정을 가까운 사람과 나눠보세요.",
 "다음 일로 넘어가기 전에 잠시 이 기분을 만끽하세요.",
 ],
 strategies_Gratitude: [
 "이 일기와 함께 적어가는 감사 목록에 한 가지를 추가하세요.",
 "관련된 사람에게 감사하다고 말해보세요.",
 "이 느낌이 몸에서 어떻게 느껴지는지 알아채고 이름을 붙여보세요.",
 ],
 strategies_Calm: [
 "이 평온함을 만든 조건을 기록하고 그 습관을 지켜보세요.",
 "이 안정된 순간을 활용해 미뤄둔 일을 계획해보세요.",
 "몇 분간의 느린 호흡이 이 상태를 더 길게 유지해줄 수 있어요.",
 ],
 strategies_Sadness: [
 "판단하지 않고 그 감정을 받아들이세요 — 슬픔은 결함이 아니라 정보입니다.",
 "짧은 메시지라도 신뢰하는 사람에게 연락해보세요.",
 "오늘 자신을 위해 작고 부드러운 일을 하나 해보세요 (산책, 차 한 잔, 휴식).",
 "거의 매일 2주 이상 지속된다면 전문가와 상담을 고려해보세요.",
 ],
 strategies_Anxiety: [
 "5-4-3-2-1 그라운딩 기법을 시도해보세요: 보이는 것 5개, 들리는 것 4개, 만져지는 것 3개, 냄새 2개, 맛 1개.",
 "구체적인 걱정을 적고, 취할 수 있는 작은 행동 하나를 적어보세요.",
 "박스 호흡법: 4초 들이쉬고, 4초 멈추고, 4초 내쉬고, 4초 멈추기를 2분간 반복하세요.",
 "걱정을 키운다면 야간 스크롤이나 뉴스 시청을 줄여보세요.",
 ],
 strategies_Anger: [
 "반응하기 전에 잠시 멈추세요 — 먼저 천천히 10번 숨을 쉬어보세요.",
 "먼저 사적으로 솔직한 버전을 적고, 실제로 말할 더 차분한 버전을 다시 적어보세요.",
 "신체적 해소가 도움이 됩니다 — 결정을 내리기 전에 빠르게 걷거나 스트레칭을 해보세요.",
 ],
 strategies_Stress: [
 "가장 급한 일 하나를 고르고 한 시간 동안 나머지는 무시하세요.",
 "화면에서 벗어나 5분간 휴식을 취하세요.",
 "마음에 있는 모든 것을 적고 '오늘', '나중에', '내가 떠안을 일이 아님'으로 분류하세요.",
 "지난 이틀간의 수면을 점검하세요 — 피로는 스트레스를 증폭시킵니다.",
 ],
 strategies_Neutral: [
 "강한 감정이 감지되지 않았어요 — 괜찮습니다. 다음에는 조금 더 자세히 적어보세요.",
 "오늘의 구체적인 한 순간을, 좋든 나쁘든 떠올려보고 그 느낌을 되짚어보세요.",
 ],
 },

 es: {
 appTitle: "Canaliza Tu Yo", langBtnLabel: "Idioma", themeBtnLabel: "Tema",
 themeLight: "Claro", themeDark: "Oscuro", themeInvert: "Fotonegativo", themeMulticolor: "Multicolor",
 signUpBtn: "Registrarse", logInBtn: "Iniciar sesión", logOutBtn: "Cerrar sesión",
 tabDashboard: "Panel", tabWrite: "Escribir", tabHistory: "Historial y Reflexión", tabSettings: "Configuración",
 dashboardWelcome: "Bienvenido de nuevo", dashboardSubtitle: "Un vistazo rápido a tu diario, y un pequeño espacio para escribir.",
 statTotalEntries: "Entradas Totales", statStreak: "Racha de Días", statTopEmotion: "Emoción Principal",
 quickEntryTitle: "Entrada Rápida", tabCommunity: "Comunidad", communityTitle: "Comunidad",
 communityDesc: "Un espacio de demostración local para chatear — son compañeros de muestra en este dispositivo, no personas reales en otras instalaciones.",
 messagePlaceholder: "Escribe un mensaje...", sendBtn: "Enviar", noMessagesYet: "Aún no hay mensajes — ¡saluda!",
 captionToggleLabel: "Mostrar subtítulos en vivo al hablar (para personas sordas o con dificultad auditiva)",
 progressTitle: "Progreso de Hoy", newEntryTitle: "Nueva Entrada",
 entryPlaceholder: "¿Cómo te sientes? ¿Qué pasó hoy?", saveEntryBtn: "Guardar Entrada",
 entryAiDesc: "Escribe sobre tu día en las secciones que correspondan. Un asistente de IA leerá tus palabras y te las reflejará.",
 entryMorningLabel: "Mañana", entryMorningPlaceholder: "¿Cómo fue tu mañana?",
 entryAfternoonLabel: "Tarde", entryAfternoonPlaceholder: "¿Cómo fue tu tarde?",
 entryNightLabel: "Noche", entryNightPlaceholder: "¿Cómo terminó la noche?",
 generateReflectionBtn: "Generar Reflexión", aiLoadingMsg: "Reflexionando sobre tu día…",
 missingApiKeyMsg: "Agrega una clave de API de Gemini en Configuración para generar reflexiones con IA.",
 aiRequestFailedMsg: "Algo salió mal al contactar al asistente de IA. Inténtalo de nuevo.",
 noSummaryMsg: "Todavía no hay nada que resumir.",
 aiResourcesTitle: "Recursos que podrían ayudar", aiResourcesDisclaimer: "Sugerido por IA, no sustituye el apoyo profesional.",
 favoriteResourceLabel: "Marcar este recurso como favorito", noFavoritesMsg: "Aún no has marcado ningún recurso como favorito.",
 reflectionTitle: "Reflexión sobre esta entrada", predominantLabel: "Emoción predominante detectada:",
 filterTitle: "Filtro", timeOfDayLabel: "Momento del día:",
 timeAll: "Todos", timeMorning: "Mañana", timeAfternoon: "Tarde", timeEvening: "Noche", timeNight: "Madrugada", timeDay: "Día Completo",
 emotionTrendTitle: "Tendencia Emocional", allEntriesTitle: "Todas las Entradas",
 emotionLibraryTitle: "Biblioteca de Emociones", emotionLibraryDesc: "Explora tus entradas anteriores agrupadas por la emoción detectada en ellas.",
 noEntriesYet: "Aún no hay entradas.", nothingToChart: "Nada que mostrar todavía.",
 prefTimeFrameTitle: "Momento(s) Preferido(s)",
 prefTimeFrameDesc: "Elige cuándo durante el día te gustaría que te recordemos escribir.",
 writingFreqTitle: "Frecuencia de Escritura", writingFreqDesc: "¿Cuántas entradas te gustaría escribir?",
 perDay: "por día", perWeek: "por semana", saveSettingsBtn: "Guardar Configuración", settingsSavedMsg: "Configuración guardada.",
 signupTitle: "Crea tu cuenta", loginTitle: "Iniciar sesión",
 lblUsername: "Usuario", lblPassword: "Contraseña", lblConfirmPassword: "Confirmar Contraseña", lblAge: "Edad",
 lblGender: "Género", lblLocation: "Ubicación", optionalTag: "(opcional)", locationPlaceholder: "Ciudad, País",
 genderPreferNot: "Prefiero no decirlo", genderFemale: "Femenino", genderMale: "Masculino", genderNonBinary: "No binario",
 interestsLegend: "Intereses naturales",
 interestReading: "Lectura", interestSports: "Deportes", interestMusic: "Música", interestArt: "Arte",
 interestTravel: "Viajes", interestCooking: "Cocina", interestGaming: "Videojuegos", interestNature: "Naturaleza",
 interestTechnology: "Tecnología", interestFitness: "Ejercicio", interestWriting: "Escritura", interestMovies: "Películas/TV",
 cancelBtn: "Cancelar", createAccountBtn: "Crear Cuenta", continueBtn: "Continuar",
 youthPreview: "Se registrará con un perfil Juvenil.", adultPreview: "Se registrará con un perfil Adulto.",
 errUsernameAgeRequired: "Se requiere usuario y edad.", errUsernameTaken: "Ese usuario ya está en uso.",
 errPasswordTooShort: "La contraseña debe tener al menos 4 caracteres.", errPasswordsMismatch: "Las contraseñas no coinciden.",
 errLoginIncorrect: "Usuario o contraseña incorrectos.",
 welcomeText: "Hola, {username} ({status})", youthLabel: "joven", adultLabel: "adulto",
 tfaTitle: "Verifica que eres tú", tfaInstructions: "Toca los números en orden de menor a mayor.",
 tfaWordInstructions: "Selecciona la palabra que pertenece a la categoría indicada.",
 tfaCategoryPrompt: "¿Cuál de estas pertenece a la categoría {category}?",
 tfaErrorMsg: "No es correcto — aquí hay un nuevo código. Inténtalo de nuevo.", tfaVerifiedBtn: "Verificado — Continuar",
 tfaCodeInstructions: "Escribe el código que aparece abajo exactamente como se muestra.", tfaCodePlaceholder: "Escribe el código aquí", tfaVerifyBtn: "Verificar",
 aiSettingsTitle: "Reflexiones de IA",
 aiSettingsDesc: "Agrega tu propia clave de API de Google Gemini para habilitar resúmenes diarios y sugerencias de recursos generados por IA. Tu clave se guarda solo en este navegador, y nunca se envía a ningún lugar excepto a la API de Google.",
 lblGeminiKey: "Clave de API de Gemini", geminiKeyPlaceholder: "Pega tu clave de API", saveKeyBtn: "Guardar Clave", keySavedMsg: "Clave de API guardada.",
 calendarCardTitle: "Calendario del Diario", calendarCardDesc: "Elige días específicos del año que quieras dedicar a escribir.",
 calendarBtn: "Seleccionar Días", calendarDialogTitle: "Planifica tus Días de Escritura",
 calendarDialogDesc: "Haz clic en cualquier día para marcarlo como dedicado a escribir. Haz clic de nuevo para desmarcarlo.",
 closeBtn: "Cerrar", plannedSummary: "{count} día(s) planeados este mes",
 monthlyPlanTitle: "Tu Plan Mensual de Escritura",
 monthlyPlanIntro: "¡Felicidades por tu primera entrada! Tu plan mensual comienza hoy, {date}. ¿Quieres planear más días este mes?",
 monthlyPlanCta: "Elegir Mis Días", gotItBtn: "Entendido",
 searchDialogTitle: "Buscar en tus Entradas", searchPlaceholder: "Buscar por palabra clave...",
 searchNoResults: "Ninguna entrada coincide con tu búsqueda.",
 guestLimitTitle: "Guarda tu Progreso",
 guestLimitMessage: "Has alcanzado el límite de 10 entradas para invitados. Crea una cuenta o inicia sesión para seguir guardando tus reflexiones.",
 notNowBtn: "Ahora No",
 profileTitle: "Mi Perfil", profileUsernameLabel: "Usuario", profileSurveyTitle: "Resultados de la Encuesta",
 profileNoSurvey: "No hay encuesta registrada para esta cuenta.",
 profilePasswordTitle: "Contraseña", changePasswordBtn: "Cambiar Contraseña",
 currentPasswordLabel: "Contraseña Actual", newPasswordLabel: "Nueva Contraseña",
 confirmNewPasswordLabel: "Confirmar Nueva Contraseña", savePasswordBtn: "Guardar Contraseña",
 passwordChangedMsg: "Contraseña actualizada.",
 errCurrentPasswordIncorrect: "La contraseña actual es incorrecta.",
 errNewPasswordMismatch: "Las nuevas contraseñas no coinciden.",
 errNewPasswordTooShort: "La nueva contraseña debe tener al menos 4 caracteres.",
 surveyAnswerYes: "Sí", surveyAnswerNo: "No",
 profilePictureLabel: "Foto de Perfil", uploadPhotoBtn: "Subir Foto",
 errAvatarTooLarge: "Por favor elige una imagen menor a 2MB.",
 homeTaglineDark: "Registra tus emociones. Reflexiona sobre tus días. Crece a tu propio ritmo.",
 homeTaglineLight: "¿Ya escribes con nosotros? Bienvenido de nuevo.",
 continueAsGuest: "Continuar como Invitado",
 lightModeBtn: "Claro", darkModeBtn: "Oscuro",
 musicOnBtn: "Detener Música", musicOffBtn: "Reproducir Música",
 readAloudBtn: "Leer en Voz Alta", stopReadingBtn: "Detener Lectura",
 progressSummary: "{count} de {target} entradas escritas esta {period}.", periodDay: "día", periodWeek: "semana",
 guestCounterTitle: "Entradas Gratuitas", guestCounterSummary: "{count} de {limit} entradas gratuitas usadas. Regístrate para seguir guardando.",
 resetConfirmTitle: "Nuevo Comienzo",
 resetConfirmMessage: "Este diario tiene un nuevo aspecto. ¿Quieres borrar las entradas anteriores a esta actualización, o conservarlas?",
 resetConfirmKeepBtn: "Conservar mis Entradas", resetConfirmClearBtn: "Borrar Entradas",
 timeFrameHintPreferred: "Ahora es {now}. Tu(s) momento(s) preferido(s) para escribir: {prefs}.",
 timeFrameHintGood: "Ahora es {now} — un buen momento para escribir, según tus preferencias.",
 emotion_Joy: "Alegría", emotion_Gratitude: "Gratitud", emotion_Calm: "Calma", emotion_Sadness: "Tristeza",
 emotion_Anxiety: "Ansiedad", emotion_Anger: "Enojo", emotion_Stress: "Estrés", emotion_Neutral: "Neutral",
 strategies_Joy: [
 "Anota qué hizo bueno este momento, para poder recrearlo.",
 "Comparte este sentimiento con alguien cercano a ti.",
 "Disfrútalo un minuto antes de pasar a la siguiente tarea.",
 ],
 strategies_Gratitude: [
 "Añade algo a una lista de gratitud que mantengas junto a este diario.",
 "Dile a la persona involucrada que la aprecias.",
 "Nota cómo se siente esto en tu cuerpo — nómbralo para reconocerlo de nuevo.",
 ],
 strategies_Calm: [
 "Anota qué condiciones llevaron a esta calma — protege esa rutina.",
 "Usa este momento estable para planear algo que has estado postergando.",
 "Unos minutos de respiración lenta pueden prolongar este estado.",
 ],
 strategies_Sadness: [
 "Permite el sentimiento sin juzgarlo — la tristeza es información, no un defecto.",
 "Contacta a una persona de confianza, aunque sea con un mensaje corto.",
 "Haz algo pequeño y amable por ti hoy (caminar, té, descansar).",
 "Si persiste casi todos los días por dos semanas o más, considera hablar con un profesional.",
 ],
 strategies_Anxiety: [
 "Prueba el ejercicio 5-4-3-2-1: 5 cosas que ves, 4 que oyes, 3 que sientes, 2 que huelas, 1 que saboreas.",
 "Anota la preocupación específica y una pequeña acción que puedas tomar.",
 "Respiración en caja: inhala 4s, sostén 4s, exhala 4s, sostén 4s, repite 2 minutos.",
 "Limita el uso de pantallas/noticias nocturnas si alimentan la preocupación.",
 ],
 strategies_Anger: [
 "Pausa antes de responder a lo que lo provocó — 10 respiraciones lentas primero.",
 "Escribe la versión sin filtro en privado, luego una versión más calmada que dirías realmente.",
 "La liberación física ayuda: una caminata rápida o estiramientos antes de decidir qué hacer.",
 ],
 strategies_Stress: [
 "Elige la tarea más urgente e ignora el resto por la próxima hora.",
 "Toma un descanso de 5 minutos lejos de las pantallas.",
 "Anota todo lo que tienes en mente, luego clasifica en 'hoy', 'después' y 'no es mío'.",
 "Revisa tu sueño de las últimas dos noches — la fatiga amplifica el estrés.",
 ],
 strategies_Neutral: [
 "No se detectó una emoción fuerte — está perfectamente bien. Intenta añadir más detalle la próxima vez.",
 "Reflexiona sobre un momento específico de hoy, bueno o malo, y cómo se sintió.",
 ],
 },

 fr: {
 appTitle: "Canalise Toi", langBtnLabel: "Langue", themeBtnLabel: "Thème",
 themeLight: "Clair", themeDark: "Sombre", themeInvert: "Photonégatif", themeMulticolor: "Multicolore",
 signUpBtn: "S'inscrire", logInBtn: "Se connecter", logOutBtn: "Se déconnecter",
 tabDashboard: "Tableau de Bord", tabWrite: "Écrire", tabHistory: "Historique et Réflexion", tabSettings: "Paramètres",
 dashboardWelcome: "Bon retour", dashboardSubtitle: "Un aperçu rapide de votre journal, et un petit espace pour écrire.",
 statTotalEntries: "Entrées Totales", statStreak: "Série de Jours", statTopEmotion: "Émotion Principale",
 quickEntryTitle: "Entrée Rapide", tabCommunity: "Communauté", communityTitle: "Communauté",
 communityDesc: "Un espace de démonstration local pour discuter — ce sont des compagnons fictifs sur cet appareil, pas de vraies personnes sur d'autres installations.",
 messagePlaceholder: "Écrivez un message...", sendBtn: "Envoyer", noMessagesYet: "Pas encore de messages — dites bonjour !",
 captionToggleLabel: "Afficher les sous-titres en direct en parlant (pour les personnes sourdes ou malentendantes)",
 progressTitle: "Progrès du Jour", newEntryTitle: "Nouvelle Entrée",
 entryPlaceholder: "Comment vous sentez-vous ? Que s'est-il passé aujourd'hui ?", saveEntryBtn: "Enregistrer",
 entryAiDesc: "Écrivez sur votre journée dans les sections qui s'appliquent. Un assistant IA lira vos mots et vous les reflétera.",
 entryMorningLabel: "Matin", entryMorningPlaceholder: "Comment s'est passée votre matinée ?",
 entryAfternoonLabel: "Après-midi", entryAfternoonPlaceholder: "Comment s'est passé votre après-midi ?",
 entryNightLabel: "Nuit", entryNightPlaceholder: "Comment s'est terminée la soirée ?",
 generateReflectionBtn: "Générer une Réflexion", aiLoadingMsg: "Réflexion sur votre journée…",
 missingApiKeyMsg: "Ajoutez une clé API Gemini dans les Paramètres pour générer des réflexions IA.",
 aiRequestFailedMsg: "Une erreur s'est produite en contactant l'assistant IA. Veuillez réessayer.",
 noSummaryMsg: "Rien à résumer pour le moment.",
 aiResourcesTitle: "Ressources qui pourraient aider", aiResourcesDisclaimer: "Suggéré par l'IA, ne remplace pas un soutien professionnel.",
 favoriteResourceLabel: "Ajouter cette ressource aux favoris", noFavoritesMsg: "Vous n'avez encore ajouté aucune ressource aux favoris.",
 reflectionTitle: "Réflexion sur cette entrée", predominantLabel: "Émotion prédominante détectée :",
 filterTitle: "Filtre", timeOfDayLabel: "Moment de la journée :",
 timeAll: "Tous", timeMorning: "Matin", timeAfternoon: "Après-midi", timeEvening: "Soir", timeNight: "Nuit", timeDay: "Journée Complète",
 emotionTrendTitle: "Tendance Émotionnelle", allEntriesTitle: "Toutes les Entrées",
 emotionLibraryTitle: "Bibliothèque d'Émotions", emotionLibraryDesc: "Parcourez vos entrées passées regroupées par l'émotion détectée.",
 noEntriesYet: "Pas encore d'entrées.", nothingToChart: "Rien à afficher pour l'instant.",
 prefTimeFrameTitle: "Moment(s) Préféré(s)",
 prefTimeFrameDesc: "Choisissez quand, dans la journée, vous aimeriez être invité à écrire.",
 writingFreqTitle: "Fréquence d'Écriture", writingFreqDesc: "Combien d'entrées souhaitez-vous écrire ?",
 perDay: "par jour", perWeek: "par semaine", saveSettingsBtn: "Enregistrer", settingsSavedMsg: "Paramètres enregistrés.",
 signupTitle: "Créez votre compte", loginTitle: "Connexion",
 lblUsername: "Nom d'utilisateur", lblPassword: "Mot de passe", lblConfirmPassword: "Confirmer le mot de passe", lblAge: "Âge",
 lblGender: "Genre", lblLocation: "Lieu", optionalTag: "(facultatif)", locationPlaceholder: "Ville, Pays",
 genderPreferNot: "Préfère ne pas dire", genderFemale: "Féminin", genderMale: "Masculin", genderNonBinary: "Non-binaire",
 interestsLegend: "Centres d'intérêt naturels",
 interestReading: "Lecture", interestSports: "Sports", interestMusic: "Musique", interestArt: "Art",
 interestTravel: "Voyage", interestCooking: "Cuisine", interestGaming: "Jeux vidéo", interestNature: "Nature",
 interestTechnology: "Technologie", interestFitness: "Fitness", interestWriting: "Écriture", interestMovies: "Films/TV",
 cancelBtn: "Annuler", createAccountBtn: "Créer un compte", continueBtn: "Continuer",
 youthPreview: "Vous serez inscrit avec un profil Jeunesse.", adultPreview: "Vous serez inscrit avec un profil Adulte.",
 errUsernameAgeRequired: "Le nom d'utilisateur et l'âge sont requis.", errUsernameTaken: "Ce nom d'utilisateur est déjà pris.",
 errPasswordTooShort: "Le mot de passe doit comporter au moins 4 caractères.", errPasswordsMismatch: "Les mots de passe ne correspondent pas.",
 errLoginIncorrect: "Nom d'utilisateur ou mot de passe incorrect.",
 welcomeText: "Salut, {username} ({status})", youthLabel: "jeune", adultLabel: "adulte",
 tfaTitle: "Vérifiez que c'est vous", tfaInstructions: "Touchez les nombres dans l'ordre du plus petit au plus grand.",
 tfaWordInstructions: "Sélectionnez le mot qui appartient à la catégorie indiquée.",
 tfaCategoryPrompt: "Lequel appartient à la catégorie {category} ?",
 tfaErrorMsg: "Ce n'est pas tout à fait ça — voici un nouveau code. Réessayez.", tfaVerifiedBtn: "Vérifié — Continuer",
 tfaCodeInstructions: "Tapez le code ci-dessous exactement comme il apparaît.", tfaCodePlaceholder: "Tapez le code ici", tfaVerifyBtn: "Vérifier",
 aiSettingsTitle: "Réflexions IA",
 aiSettingsDesc: "Ajoutez votre propre clé API Google Gemini pour activer les résumés quotidiens et les suggestions de ressources générés par IA. Votre clé est stockée uniquement dans ce navigateur, et n'est jamais envoyée ailleurs qu'à l'API Google.",
 lblGeminiKey: "Clé API Gemini", geminiKeyPlaceholder: "Collez votre clé API", saveKeyBtn: "Enregistrer la Clé", keySavedMsg: "Clé API enregistrée.",
 calendarCardTitle: "Calendrier du Journal", calendarCardDesc: "Choisissez des jours précis de l'année à consacrer à l'écriture.",
 calendarBtn: "Sélectionner des Jours", calendarDialogTitle: "Planifiez vos Jours d'Écriture",
 calendarDialogDesc: "Cliquez sur un jour pour le marquer comme dédié à l'écriture. Cliquez à nouveau pour le démarquer.",
 closeBtn: "Fermer", plannedSummary: "{count} jour(s) prévu(s) ce mois-ci",
 monthlyPlanTitle: "Votre Plan d'Écriture Mensuel",
 monthlyPlanIntro: "Félicitations pour votre première entrée ! Votre plan mensuel commence aujourd'hui, {date}. Voulez-vous planifier plus de jours ce mois-ci ?",
 monthlyPlanCta: "Choisir Mes Jours", gotItBtn: "Compris",
 searchDialogTitle: "Rechercher dans vos Entrées", searchPlaceholder: "Rechercher par mot-clé...",
 searchNoResults: "Aucune entrée ne correspond à votre recherche.",
 guestLimitTitle: "Enregistrez votre Progression",
 guestLimitMessage: "Vous avez atteint la limite de 10 entrées pour les invités. Créez un compte ou connectez-vous pour continuer à enregistrer vos réflexions.",
 notNowBtn: "Pas Maintenant",
 profileTitle: "Mon Profil", profileUsernameLabel: "Nom d'utilisateur", profileSurveyTitle: "Résultats du Sondage",
 profileNoSurvey: "Aucun sondage enregistré pour ce compte.",
 profilePasswordTitle: "Mot de passe", changePasswordBtn: "Changer le Mot de Passe",
 currentPasswordLabel: "Mot de Passe Actuel", newPasswordLabel: "Nouveau Mot de Passe",
 confirmNewPasswordLabel: "Confirmer le Nouveau Mot de Passe", savePasswordBtn: "Enregistrer le Mot de Passe",
 passwordChangedMsg: "Mot de passe mis à jour.",
 errCurrentPasswordIncorrect: "Le mot de passe actuel est incorrect.",
 errNewPasswordMismatch: "Les nouveaux mots de passe ne correspondent pas.",
 errNewPasswordTooShort: "Le nouveau mot de passe doit comporter au moins 4 caractères.",
 surveyAnswerYes: "Oui", surveyAnswerNo: "Non",
 profilePictureLabel: "Photo de Profil", uploadPhotoBtn: "Téléverser une Photo",
 errAvatarTooLarge: "Veuillez choisir une image de moins de 2 Mo.",
 homeTaglineDark: "Suivez vos humeurs. Réfléchissez à vos journées. Évoluez à votre rythme.",
 homeTaglineLight: "Vous tenez déjà un journal avec nous ? Bon retour.",
 continueAsGuest: "Continuer en tant qu'Invité",
 lightModeBtn: "Clair", darkModeBtn: "Sombre",
 musicOnBtn: "Arrêter la Musique", musicOffBtn: "Jouer la Musique",
 readAloudBtn: "Lire à Haute Voix", stopReadingBtn: "Arrêter la Lecture",
 progressSummary: "{count} sur {target} entrées écrites cette {period}.", periodDay: "journée", periodWeek: "semaine",
 guestCounterTitle: "Entrées Gratuites", guestCounterSummary: "{count} sur {limit} entrées gratuites utilisées. Inscrivez-vous pour continuer.",
 resetConfirmTitle: "Nouveau Départ",
 resetConfirmMessage: "Ce journal a un nouveau look. Voulez-vous effacer les entrées écrites avant cette mise à jour, ou les conserver ?",
 resetConfirmKeepBtn: "Garder Mes Entrées", resetConfirmClearBtn: "Effacer les Entrées",
 timeFrameHintPreferred: "Il est actuellement {now}. Votre/vos moment(s) préféré(s) pour écrire : {prefs}.",
 timeFrameHintGood: "Il est actuellement {now} — un bon moment pour écrire, selon vos préférences.",
 emotion_Joy: "Joie", emotion_Gratitude: "Gratitude", emotion_Calm: "Calme", emotion_Sadness: "Tristesse",
 emotion_Anxiety: "Anxiété", emotion_Anger: "Colère", emotion_Stress: "Stress", emotion_Neutral: "Neutre",
 strategies_Joy: [
 "Notez ce qui a rendu ce moment agréable, pour pouvoir le recréer.",
 "Partagez ce sentiment avec quelqu'un de proche.",
 "Profitez-en une minute avant de passer à la tâche suivante.",
 ],
 strategies_Gratitude: [
 "Ajoutez un élément à une liste de gratitude tenue avec ce journal.",
 "Dites à la personne concernée que vous l'appréciez.",
 "Remarquez comment cela se ressent dans votre corps — nommez-le pour le reconnaître à nouveau.",
 ],
 strategies_Calm: [
 "Notez les conditions qui ont mené à ce calme — protégez cette routine.",
 "Utilisez ce moment stable pour planifier quelque chose que vous repoussez.",
 "Quelques minutes de respiration lente peuvent prolonger cet état.",
 ],
 strategies_Sadness: [
 "Laissez le sentiment exister sans le juger — la tristesse est une information, pas un défaut.",
 "Contactez une personne de confiance, même avec un court message.",
 "Faites une petite chose douce pour vous aujourd'hui (marche, thé, repos).",
 "Si cela persiste presque tous les jours pendant deux semaines ou plus, parlez à un professionnel.",
 ],
 strategies_Anxiety: [
 "Essayez l'exercice 5-4-3-2-1 : 5 choses que vous voyez, 4 que vous entendez, 3 que vous touchez, 2 que vous sentez, 1 que vous goûtez.",
 "Notez l'inquiétude précise, puis une petite action possible.",
 "Respiration carrée : inspirez 4s, retenez 4s, expirez 4s, retenez 4s, répétez 2 minutes.",
 "Limitez les écrans/actualités nocturnes si cela alimente l'inquiétude.",
 ],
 strategies_Anger: [
 "Faites une pause avant de répondre — 10 respirations lentes d'abord.",
 "Écrivez la version brute en privé, puis une version plus calme que vous diriez vraiment.",
 "La libération physique aide : marche rapide ou étirements avant de décider quoi faire.",
 ],
 strategies_Stress: [
 "Choisissez la tâche la plus urgente et ignorez le reste pendant une heure.",
 "Prenez une pause de 5 minutes loin des écrans.",
 "Notez tout ce qui vous préoccupe, puis triez en 'aujourd'hui', 'plus tard' et 'pas à moi de porter'.",
 "Vérifiez votre sommeil des deux dernières nuits — la fatigue amplifie le stress.",
 ],
 strategies_Neutral: [
 "Aucune émotion forte détectée — c'est tout à fait normal. Ajoutez plus de détails la prochaine fois.",
 "Réfléchissez à un moment précis d'aujourd'hui, bon ou mauvais, et à ce qu'il a fait ressentir.",
 ],
 },

 ja: {
 appTitle: "チャンネル・ユー", langBtnLabel: "言語", themeBtnLabel: "テーマ",
 themeLight: "ライト", themeDark: "ダーク", themeInvert: "ネガ反転", themeMulticolor: "マルチカラー",
 signUpBtn: "登録", logInBtn: "ログイン", logOutBtn: "ログアウト",
 tabDashboard: "ダッシュボード", tabWrite: "書く", tabHistory: "履歴と振り返り", tabSettings: "設定",
 dashboardWelcome: "お帰りなさい", dashboardSubtitle: "あなたの記録を一目で確認、そして書くための小さな空間。",
 statTotalEntries: "合計記録数", statStreak: "連続記録日数", statTopEmotion: "主な感情",
 quickEntryTitle: "クイック記録", tabCommunity: "コミュニティ", communityTitle: "コミュニティ",
 communityDesc: "ローカルのデモチャットスペースです — これはこの端末上のサンプルの仲間で、他のインストール先にいる実在の人物ではありません。",
 messagePlaceholder: "メッセージを入力...", sendBtn: "送信", noMessagesYet: "まだメッセージがありません — 挨拶してみましょう！",
 captionToggleLabel: "話している間ライブ字幕を表示する（聴覚障がいのある方向け）",
 progressTitle: "今日の進捗", newEntryTitle: "新しい記録",
 entryPlaceholder: "今の気分は？今日何がありましたか？", saveEntryBtn: "記録を保存",
 entryAiDesc: "当てはまる項目に今日の出来事を書いてください。AIアシスタントがあなたの言葉を読み取り、振り返りを返します。",
 entryMorningLabel: "朝", entryMorningPlaceholder: "朝はどうでしたか？",
 entryAfternoonLabel: "午後", entryAfternoonPlaceholder: "午後はどうでしたか？",
 entryNightLabel: "夜", entryNightPlaceholder: "夜はどのように終わりましたか？",
 generateReflectionBtn: "振り返りを生成", aiLoadingMsg: "あなたの一日を振り返っています…",
 missingApiKeyMsg: "AIによる振り返りを生成するには、設定でGemini APIキーを追加してください。",
 aiRequestFailedMsg: "AIアシスタントへの接続中に問題が発生しました。もう一度お試しください。",
 noSummaryMsg: "まだ要約する内容がありません。",
 aiResourcesTitle: "役立つかもしれないリソース", aiResourcesDisclaimer: "AIによる提案であり、専門家による支援の代わりにはなりません。",
 favoriteResourceLabel: "このリソースをお気に入りに登録", noFavoritesMsg: "まだお気に入りのリソースがありません。",
 reflectionTitle: "この記録についての振り返り", predominantLabel: "検出された主な感情：",
 filterTitle: "フィルター", timeOfDayLabel: "時間帯：",
 timeAll: "すべて", timeMorning: "朝", timeAfternoon: "午後", timeEvening: "夕方", timeNight: "夜", timeDay: "一日全体",
 emotionTrendTitle: "感情の傾向", allEntriesTitle: "すべての記録",
 emotionLibraryTitle: "感情ライブラリー", emotionLibraryDesc: "検出された感情ごとに過去の記録をまとめて見ることができます。",
 noEntriesYet: "まだ記録がありません。", nothingToChart: "表示できるデータがまだありません。",
 prefTimeFrameTitle: "希望の時間帯",
 prefTimeFrameDesc: "1日のうち、いつ記録を促されたいか選んでください。",
 writingFreqTitle: "記録頻度", writingFreqDesc: "どのくらいの頻度で記録したいですか？",
 perDay: "1日あたり", perWeek: "1週間あたり", saveSettingsBtn: "設定を保存", settingsSavedMsg: "設定を保存しました。",
 signupTitle: "アカウントを作成", loginTitle: "ログイン",
 lblUsername: "ユーザー名", lblPassword: "パスワード", lblConfirmPassword: "パスワード確認", lblAge: "年齢",
 lblGender: "性別", lblLocation: "場所", optionalTag: "（任意）", locationPlaceholder: "市、国",
 genderPreferNot: "回答しない", genderFemale: "女性", genderMale: "男性", genderNonBinary: "ノンバイナリー",
 interestsLegend: "自然な興味",
 interestReading: "読書", interestSports: "スポーツ", interestMusic: "音楽", interestArt: "アート",
 interestTravel: "旅行", interestCooking: "料理", interestGaming: "ゲーム", interestNature: "自然",
 interestTechnology: "テクノロジー", interestFitness: "フィットネス", interestWriting: "ライティング", interestMovies: "映画/TV",
 cancelBtn: "キャンセル", createAccountBtn: "アカウント作成", continueBtn: "続ける",
 youthPreview: "ユース（未成年）プロフィールで登録されます。", adultPreview: "アダルト（成人）プロフィールで登録されます。",
 errUsernameAgeRequired: "ユーザー名と年齢は必須です。", errUsernameTaken: "そのユーザー名は既に使用されています。",
 errPasswordTooShort: "パスワードは4文字以上必要です。", errPasswordsMismatch: "パスワードが一致しません。",
 errLoginIncorrect: "ユーザー名またはパスワードが正しくありません。",
 welcomeText: "こんにちは、{username}さん（{status}）", youthLabel: "ユース", adultLabel: "アダルト",
 tfaTitle: "本人確認", tfaInstructions: "数字を小さい順にタップしてください。",
 tfaWordInstructions: "指定されたカテゴリーに当てはまる単語を選んでください。",
 tfaCategoryPrompt: "次のうち「{category}」に当てはまるものはどれですか？",
 tfaErrorMsg: "違います — 新しいコードです。もう一度お試しください。", tfaVerifiedBtn: "確認完了 — 続ける",
 tfaCodeInstructions: "以下に表示されているコードをそのまま入力してください。", tfaCodePlaceholder: "ここにコードを入力", tfaVerifyBtn: "確認",
 aiSettingsTitle: "AIによる振り返り",
 aiSettingsDesc: "ご自身のGoogle Gemini APIキーを追加すると、AIによる日々の要約とリソースの提案が利用できます。キーはこのブラウザにのみ保存され、Google APIへの送信以外には使用されません。",
 lblGeminiKey: "Gemini APIキー", geminiKeyPlaceholder: "APIキーを貼り付けてください", saveKeyBtn: "キーを保存", keySavedMsg: "APIキーを保存しました。",
 calendarCardTitle: "ジャーナルカレンダー", calendarCardDesc: "1年の中で記録に充てたい特定の日を選びましょう。",
 calendarBtn: "記録日を選択", calendarDialogTitle: "記録日を計画する",
 calendarDialogDesc: "日付をクリックすると記録したい日としてマークされます。再度クリックで解除されます。",
 closeBtn: "閉じる", plannedSummary: "今月は{count}日計画済み",
 monthlyPlanTitle: "あなたの月間記録プラン",
 monthlyPlanIntro: "最初の記録おめでとうございます！あなたの月間プランは今日{date}から始まります。今月さらに日を計画しますか？",
 monthlyPlanCta: "記録日を選ぶ", gotItBtn: "わかりました",
 searchDialogTitle: "記録を検索", searchPlaceholder: "キーワードで検索...",
 searchNoResults: "検索に一致する記録がありません。",
 guestLimitTitle: "進捗を保存する",
 guestLimitMessage: "ゲストの上限である10件の記録に達しました。振り返りを保存し続けるには、アカウントを作成するかログインしてください。",
 notNowBtn: "後で",
 profileTitle: "マイプロフィール", profileUsernameLabel: "ユーザー名", profileSurveyTitle: "アンケート結果",
 profileNoSurvey: "このアカウントに登録されたアンケートはありません。",
 profilePasswordTitle: "パスワード", changePasswordBtn: "パスワードを変更",
 currentPasswordLabel: "現在のパスワード", newPasswordLabel: "新しいパスワード",
 confirmNewPasswordLabel: "新しいパスワード確認", savePasswordBtn: "パスワードを保存",
 passwordChangedMsg: "パスワードが更新されました。",
 errCurrentPasswordIncorrect: "現在のパスワードが正しくありません。",
 errNewPasswordMismatch: "新しいパスワードが一致しません。",
 errNewPasswordTooShort: "新しいパスワードは4文字以上必要です。",
 surveyAnswerYes: "はい", surveyAnswerNo: "いいえ",
 profilePictureLabel: "プロフィール画像", uploadPhotoBtn: "写真をアップロード",
 errAvatarTooLarge: "2MB未満の画像を選択してください。",
 homeTaglineDark: "気分を記録し、一日を振り返り、自分のペースで成長しましょう。",
 homeTaglineLight: "すでに記録をつけていますか？お帰りなさい。",
 continueAsGuest: "ゲストとして続ける",
 lightModeBtn: "ライト", darkModeBtn: "ダーク",
 musicOnBtn: "音楽を停止", musicOffBtn: "音楽を再生",
 readAloudBtn: "読み上げる", stopReadingBtn: "読み上げを停止",
 progressSummary: "今{period}、{target}件中{count}件記録しました。", periodDay: "日", periodWeek: "週",
 guestCounterTitle: "無料記録", guestCounterSummary: "無料記録{limit}件中{count}件使用済み。続けて保存するには登録してください。",
 resetConfirmTitle: "新たな始まり",
 resetConfirmMessage: "この日記は新しい見た目になりました。この更新前の記録を削除しますか、それとも残しますか？",
 resetConfirmKeepBtn: "記録を残す", resetConfirmClearBtn: "記録を削除する",
 timeFrameHintPreferred: "現在は{now}です。希望の記録時間：{prefs}。",
 timeFrameHintGood: "現在は{now}です — あなたの設定に基づくと、記録に良い時間です。",
 emotion_Joy: "喜び", emotion_Gratitude: "感謝", emotion_Calm: "穏やかさ", emotion_Sadness: "悲しみ",
 emotion_Anxiety: "不安", emotion_Anger: "怒り", emotion_Stress: "ストレス", emotion_Neutral: "ニュートラル",
 strategies_Joy: [
 "この瞬間を良くした具体的な理由を書き出し、再現できるようにしましょう。",
 "この気持ちを親しい人と共有しましょう。",
 "次のことに移る前に、少しその気持ちを味わいましょう。",
 ],
 strategies_Gratitude: [
 "この日記とともに続けている感謝リストに一項目追加しましょう。",
 "関わった人に感謝の気持ちを伝えましょう。",
 "この感覚が体にどう表れるか気づき、名前をつけて再認識できるようにしましょう。",
 ],
 strategies_Calm: [
 "この穏やかさにつながった条件を記録し、その習慣を守りましょう。",
 "この安定した時間を使って、後回しにしていたことを計画しましょう。",
 "数分間のゆっくりした呼吸でこの状態を長く保てます。",
 ],
 strategies_Sadness: [
 "判断せずにその気持ちを受け入れましょう — 悲しみは欠点ではなく情報です。",
 "短いメッセージでも構わないので、信頼できる人に連絡しましょう。",
 "今日、自分のために何か小さく優しいことをしましょう（散歩、お茶、休息）。",
 "ほぼ毎日2週間以上続く場合は、専門家に相談することを検討してください。",
 ],
 strategies_Anxiety: [
 "5-4-3-2-1のグラウンディング法を試しましょう：見えるもの5つ、聞こえるもの4つ、触れるもの3つ、匂い2つ、味1つ。",
 "具体的な心配事を書き出し、取れる小さな行動を一つ考えましょう。",
 "ボックス呼吸法：4秒吸って、4秒止めて、4秒吐いて、4秒止める。2分間繰り返します。",
 "心配を煽るなら、夜のスクロールやニュースを控えましょう。",
 ],
 strategies_Anger: [
 "反応する前に一度止まりましょう — まず10回ゆっくり呼吸します。",
 "プライベートで率直な気持ちを書き、その後実際に言うような落ち着いた表現に直しましょう。",
 "体を動かすと効果的です — どうするか決める前に早歩きやストレッチを。",
 ],
 strategies_Stress: [
 "最も急ぎの作業を一つ選び、次の1時間は他を無視しましょう。",
 "画面から離れて5分休憩しましょう。",
 "気になることを全部書き出し、『今日』『後で』『自分の責任ではない』に分類しましょう。",
 "直近2晩の睡眠を見直しましょう — 疲労はストレスを増幅させます。",
 ],
 strategies_Neutral: [
 "強い感情は検出されませんでした — それで大丈夫です。次回はもう少し詳しく書いてみましょう。",
 "今日の具体的な一瞬を、良くも悪くも振り返ってみましょう。",
 ],
 },

 ru: {
 appTitle: "Канал Себя", langBtnLabel: "Язык", themeBtnLabel: "Тема",
 themeLight: "Светлая", themeDark: "Тёмная", themeInvert: "Фотонегатив", themeMulticolor: "Многоцветная",
 signUpBtn: "Регистрация", logInBtn: "Войти", logOutBtn: "Выйти",
 tabDashboard: "Панель", tabWrite: "Написать", tabHistory: "История и Размышления", tabSettings: "Настройки",
 dashboardWelcome: "С возвращением", dashboardSubtitle: "Быстрый обзор ваших записей и уютное место для письма.",
 statTotalEntries: "Всего записей", statStreak: "Дней подряд", statTopEmotion: "Основная эмоция",
 quickEntryTitle: "Быстрая запись", tabCommunity: "Сообщество", communityTitle: "Сообщество",
 communityDesc: "Локальное демо-пространство для общения — это примерные собеседники на этом устройстве, а не реальные люди на других установках.",
 messagePlaceholder: "Введите сообщение...", sendBtn: "Отправить", noMessagesYet: "Сообщений пока нет — поздоровайтесь!",
 captionToggleLabel: "Показывать субтитры в реальном времени во время разговора (для глухих и слабослышащих)",
 progressTitle: "Прогресс за сегодня", newEntryTitle: "Новая запись",
 entryPlaceholder: "Как вы себя чувствуете? Что произошло сегодня?", saveEntryBtn: "Сохранить запись",
 entryAiDesc: "Опишите свой день в подходящих разделах. ИИ-помощник прочитает ваши слова и отразит их вам.",
 entryMorningLabel: "Утро", entryMorningPlaceholder: "Как прошло ваше утро?",
 entryAfternoonLabel: "День", entryAfternoonPlaceholder: "Как прошёл ваш день?",
 entryNightLabel: "Ночь", entryNightPlaceholder: "Как закончился вечер?",
 generateReflectionBtn: "Создать размышление", aiLoadingMsg: "Анализируем ваш день…",
 missingApiKeyMsg: "Добавьте ключ API Gemini в настройках, чтобы создавать ИИ-размышления.",
 aiRequestFailedMsg: "Возникла ошибка при обращении к ИИ-помощнику. Попробуйте снова.",
 noSummaryMsg: "Пока нечего обобщать.",
 aiResourcesTitle: "Ресурсы, которые могут помочь", aiResourcesDisclaimer: "Предложено ИИ, не заменяет профессиональную поддержку.",
 favoriteResourceLabel: "Добавить этот ресурс в избранное", noFavoritesMsg: "Вы пока не добавили ресурсы в избранное.",
 reflectionTitle: "Размышление об этой записи", predominantLabel: "Обнаруженная преобладающая эмоция:",
 filterTitle: "Фильтр", timeOfDayLabel: "Время суток:",
 timeAll: "Все", timeMorning: "Утро", timeAfternoon: "День", timeEvening: "Вечер", timeNight: "Ночь", timeDay: "Весь День",
 emotionTrendTitle: "Динамика эмоций", allEntriesTitle: "Все записи",
 emotionLibraryTitle: "Библиотека Эмоций", emotionLibraryDesc: "Просматривайте прошлые записи, сгруппированные по обнаруженной эмоции.",
 noEntriesYet: "Пока нет записей.", nothingToChart: "Пока нечего отображать.",
 prefTimeFrameTitle: "Предпочитаемое время",
 prefTimeFrameDesc: "Выберите, в какое время дня вам напоминать о записи.",
 writingFreqTitle: "Частота записей", writingFreqDesc: "Сколько записей вы хотели бы писать?",
 perDay: "в день", perWeek: "в неделю", saveSettingsBtn: "Сохранить настройки", settingsSavedMsg: "Настройки сохранены.",
 signupTitle: "Создайте учётную запись", loginTitle: "Вход",
 lblUsername: "Имя пользователя", lblPassword: "Пароль", lblConfirmPassword: "Подтвердите пароль", lblAge: "Возраст",
 lblGender: "Пол", lblLocation: "Местоположение", optionalTag: "(необязательно)", locationPlaceholder: "Город, страна",
 genderPreferNot: "Предпочитаю не указывать", genderFemale: "Женский", genderMale: "Мужской", genderNonBinary: "Небинарный",
 interestsLegend: "Естественные интересы",
 interestReading: "Чтение", interestSports: "Спорт", interestMusic: "Музыка", interestArt: "Искусство",
 interestTravel: "Путешествия", interestCooking: "Кулинария", interestGaming: "Игры", interestNature: "Природа",
 interestTechnology: "Технологии", interestFitness: "Фитнес", interestWriting: "Писательство", interestMovies: "Фильмы/ТВ",
 cancelBtn: "Отмена", createAccountBtn: "Создать аккаунт", continueBtn: "Продолжить",
 youthPreview: "Вы будете зарегистрированы с молодёжным профилем.", adultPreview: "Вы будете зарегистрированы со взрослым профилем.",
 errUsernameAgeRequired: "Требуются имя пользователя и возраст.", errUsernameTaken: "Это имя пользователя уже занято.",
 errPasswordTooShort: "Пароль должен содержать не менее 4 символов.", errPasswordsMismatch: "Пароли не совпадают.",
 errLoginIncorrect: "Неверное имя пользователя или пароль.",
 welcomeText: "Привет, {username} ({status})", youthLabel: "молодёжь", adultLabel: "взрослый",
 tfaTitle: "Подтвердите, что это вы", tfaInstructions: "Нажимайте числа по порядку от меньшего к большему.",
 tfaWordInstructions: "Выберите слово, относящееся к указанной категории.",
 tfaCategoryPrompt: "Что из этого относится к категории «{category}»?",
 tfaErrorMsg: "Не совсем — вот новый код. Попробуйте снова.", tfaVerifiedBtn: "Подтверждено — Продолжить",
 tfaCodeInstructions: "Введите код, показанный ниже, точно так, как он отображается.", tfaCodePlaceholder: "Введите код здесь", tfaVerifyBtn: "Подтвердить",
 aiSettingsTitle: "ИИ-размышления",
 aiSettingsDesc: "Добавьте свой собственный ключ API Google Gemini, чтобы включить создаваемые ИИ ежедневные сводки и рекомендации ресурсов. Ваш ключ хранится только в этом браузере и никуда не отправляется, кроме API Google.",
 lblGeminiKey: "Ключ API Gemini", geminiKeyPlaceholder: "Вставьте свой ключ API", saveKeyBtn: "Сохранить Ключ", keySavedMsg: "Ключ API сохранён.",
 calendarCardTitle: "Календарь Дневника", calendarCardDesc: "Выберите конкретные дни в году, которые вы хотите посвятить записям.",
 calendarBtn: "Выбрать Дни", calendarDialogTitle: "Запланируйте Дни для Записей",
 calendarDialogDesc: "Нажмите на день, чтобы отметить его как день для записи. Нажмите снова, чтобы снять отметку.",
 closeBtn: "Закрыть", plannedSummary: "Запланировано {count} дн. в этом месяце",
 monthlyPlanTitle: "Ваш Ежемесячный План Записей",
 monthlyPlanIntro: "Поздравляем с первой записью! Ваш месячный план начинается сегодня, {date}. Хотите запланировать больше дней в этом месяце?",
 monthlyPlanCta: "Выбрать Мои Дни", gotItBtn: "Понятно",
 searchDialogTitle: "Поиск по Записям", searchPlaceholder: "Поиск по ключевому слову...",
 searchNoResults: "Нет записей, соответствующих запросу.",
 guestLimitTitle: "Сохраните Свой Прогресс",
 guestLimitMessage: "Вы достигли лимита из 10 записей для гостей. Создайте учётную запись или войдите, чтобы продолжить сохранять свои размышления.",
 notNowBtn: "Не Сейчас",
 profileTitle: "Мой Профиль", profileUsernameLabel: "Имя пользователя", profileSurveyTitle: "Результаты Опроса",
 profileNoSurvey: "Для этой учётной записи опрос не сохранён.",
 profilePasswordTitle: "Пароль", changePasswordBtn: "Изменить Пароль",
 currentPasswordLabel: "Текущий Пароль", newPasswordLabel: "Новый Пароль",
 confirmNewPasswordLabel: "Подтвердите Новый Пароль", savePasswordBtn: "Сохранить Пароль",
 passwordChangedMsg: "Пароль обновлён.",
 errCurrentPasswordIncorrect: "Текущий пароль неверен.",
 errNewPasswordMismatch: "Новые пароли не совпадают.",
 errNewPasswordTooShort: "Новый пароль должен содержать не менее 4 символов.",
 surveyAnswerYes: "Да", surveyAnswerNo: "Нет",
 profilePictureLabel: "Фото Профиля", uploadPhotoBtn: "Загрузить Фото",
 errAvatarTooLarge: "Пожалуйста, выберите изображение меньше 2 МБ.",
 homeTaglineDark: "Отслеживайте настроение. Размышляйте о своих днях. Растите в своём темпе.",
 homeTaglineLight: "Уже ведёте дневник с нами? С возвращением.",
 continueAsGuest: "Продолжить как Гость",
 lightModeBtn: "Светлая", darkModeBtn: "Тёмная",
 musicOnBtn: "Остановить музыку", musicOffBtn: "Включить музыку",
 readAloudBtn: "Прочитать вслух", stopReadingBtn: "Остановить чтение",
 progressSummary: "{count} из {target} записей за эту {period}.", periodDay: "день", periodWeek: "неделю",
 guestCounterTitle: "Бесплатные Записи", guestCounterSummary: "Использовано {count} из {limit} бесплатных записей. Зарегистрируйтесь, чтобы продолжить.",
 resetConfirmTitle: "Новое Начало",
 resetConfirmMessage: "У этого дневника новый вид. Хотите удалить записи, сделанные до этого обновления, или оставить их?",
 resetConfirmKeepBtn: "Оставить Мои Записи", resetConfirmClearBtn: "Удалить Записи",
 timeFrameHintPreferred: "Сейчас {now}. Ваше предпочитаемое время для записей: {prefs}.",
 timeFrameHintGood: "Сейчас {now} — хорошее время для записи, согласно вашим предпочтениям.",
 emotion_Joy: "Радость", emotion_Gratitude: "Благодарность", emotion_Calm: "Спокойствие", emotion_Sadness: "Печаль",
 emotion_Anxiety: "Тревога", emotion_Anger: "Гнев", emotion_Stress: "Стресс", emotion_Neutral: "Нейтрально",
 strategies_Joy: [
 "Запишите, что именно сделало этот момент хорошим, чтобы повторить его.",
 "Поделитесь этим чувством с близким человеком.",
 "Насладитесь этим чувством минуту, прежде чем перейти к следующему делу.",
 ],
 strategies_Gratitude: [
 "Добавьте пункт в список благодарностей, который вы ведёте вместе с этим дневником.",
 "Скажите человеку, что вы его цените.",
 "Заметьте, как это ощущается в теле — назовите это, чтобы узнавать снова.",
 ],
 strategies_Calm: [
 "Отметьте, что привело к этому спокойствию — берегите эту привычку.",
 "Используйте этот стабильный момент, чтобы запланировать то, что вы откладывали.",
 "Несколько минут медленного дыхания могут продлить это состояние.",
 ],
 strategies_Sadness: [
 "Позвольте себе это чувство без осуждения — печаль это информация, а не недостаток.",
 "Свяжитесь с кем-то, кому доверяете, даже коротким сообщением.",
 "Сделайте сегодня для себя что-то маленькое и доброе (прогулка, чай, отдых).",
 "Если это продолжается почти каждый день дольше двух недель, подумайте о консультации со специалистом.",
 ],
 strategies_Anxiety: [
 "Попробуйте упражнение 5-4-3-2-1: 5 вещей, которые вы видите, 4 — слышите, 3 — трогаете, 2 — чувствуете запах, 1 — на вкус.",
 "Запишите конкретное беспокойство, затем одно небольшое действие, которое можно сделать.",
 "Квадратное дыхание: вдох 4с, задержка 4с, выдох 4с, задержка 4с, повторяйте 2 минуты.",
 "Ограничьте просмотр ленты/новостей по ночам, если это усиливает беспокойство.",
 ],
 strategies_Anger: [
 "Сделайте паузу перед ответом — сначала 10 медленных вдохов.",
 "Напишите неотредактированную версию для себя, затем более спокойную, которую вы бы действительно сказали.",
 "Физическая разрядка помогает: быстрая прогулка или растяжка перед принятием решения.",
 ],
 strategies_Stress: [
 "Выберите самую срочную задачу и игнорируйте остальное в течение часа.",
 "Сделайте 5-минутный перерыв без экранов.",
 "Запишите всё, что вас беспокоит, и разделите на 'сегодня', 'позже' и 'не моя забота'.",
 "Проверьте свой сон за последние две ночи — усталость усиливает стресс.",
 ],
 strategies_Neutral: [
 "Сильных эмоций не обнаружено — это совершенно нормально. Попробуйте добавить больше деталей в следующий раз.",
 "Подумайте о конкретном моменте сегодняшнего дня, хорошем или плохом, и о том, что вы при этом почувствовали.",
 ],
 },

 pt: {
 appTitle: "Canalize Você", langBtnLabel: "Idioma", themeBtnLabel: "Tema",
 themeLight: "Claro", themeDark: "Escuro", themeInvert: "Fotonegativo", themeMulticolor: "Multicolor",
 signUpBtn: "Cadastrar", logInBtn: "Entrar", logOutBtn: "Sair",
 tabDashboard: "Painel", tabWrite: "Escrever", tabHistory: "Histórico e Reflexão", tabSettings: "Configurações",
 dashboardWelcome: "Bem-vindo de volta", dashboardSubtitle: "Um resumo rápido do seu diário, e um cantinho aconchegante para escrever.",
 statTotalEntries: "Entradas Totais", statStreak: "Sequência de Dias", statTopEmotion: "Emoção Principal",
 quickEntryTitle: "Entrada Rápida", tabCommunity: "Comunidade", communityTitle: "Comunidade",
 communityDesc: "Um espaço de demonstração local para conversar — são companheiros de exemplo neste dispositivo, não pessoas reais em outras instalações.",
 messagePlaceholder: "Digite uma mensagem...", sendBtn: "Enviar", noMessagesYet: "Ainda sem mensagens — diga oi!",
 captionToggleLabel: "Mostrar legendas em tempo real ao falar (para pessoas surdas ou com deficiência auditiva)",
 progressTitle: "Progresso de Hoje", newEntryTitle: "Nova Entrada",
 entryPlaceholder: "Como você está se sentindo? O que aconteceu hoje?", saveEntryBtn: "Salvar Entrada",
 entryAiDesc: "Escreva sobre seu dia nas seções que se aplicarem. Um assistente de IA lerá suas palavras e as refletirá para você.",
 entryMorningLabel: "Manhã", entryMorningPlaceholder: "Como foi sua manhã?",
 entryAfternoonLabel: "Tarde", entryAfternoonPlaceholder: "Como foi sua tarde?",
 entryNightLabel: "Noite", entryNightPlaceholder: "Como terminou a noite?",
 generateReflectionBtn: "Gerar Reflexão", aiLoadingMsg: "Refletindo sobre o seu dia…",
 missingApiKeyMsg: "Adicione uma chave de API Gemini nas Configurações para gerar reflexões com IA.",
 aiRequestFailedMsg: "Algo deu errado ao contatar o assistente de IA. Tente novamente.",
 noSummaryMsg: "Ainda não há nada para resumir.",
 aiResourcesTitle: "Recursos que podem ajudar", aiResourcesDisclaimer: "Sugerido por IA, não substitui o apoio profissional.",
 favoriteResourceLabel: "Favoritar este recurso", noFavoritesMsg: "Você ainda não favoritou nenhum recurso.",
 reflectionTitle: "Reflexão sobre esta entrada", predominantLabel: "Emoção predominante detectada:",
 filterTitle: "Filtro", timeOfDayLabel: "Período do dia:",
 timeAll: "Todos", timeMorning: "Manhã", timeAfternoon: "Tarde", timeEvening: "Noite", timeNight: "Madrugada", timeDay: "Dia Completo",
 emotionTrendTitle: "Tendência Emocional", allEntriesTitle: "Todas as Entradas",
 emotionLibraryTitle: "Biblioteca de Emoções", emotionLibraryDesc: "Navegue pelas suas entradas anteriores agrupadas pela emoção detectada.",
 noEntriesYet: "Ainda sem entradas.", nothingToChart: "Nada para mostrar ainda.",
 prefTimeFrameTitle: "Período(s) Preferido(s)",
 prefTimeFrameDesc: "Escolha quando durante o dia gostaria de ser lembrado de escrever.",
 writingFreqTitle: "Frequência de Escrita", writingFreqDesc: "Quantas entradas você gostaria de escrever?",
 perDay: "por dia", perWeek: "por semana", saveSettingsBtn: "Salvar Configurações", settingsSavedMsg: "Configurações salvas.",
 signupTitle: "Crie sua conta", loginTitle: "Entrar",
 lblUsername: "Usuário", lblPassword: "Senha", lblConfirmPassword: "Confirmar Senha", lblAge: "Idade",
 lblGender: "Gênero", lblLocation: "Localização", optionalTag: "(opcional)", locationPlaceholder: "Cidade, País",
 genderPreferNot: "Prefiro não dizer", genderFemale: "Feminino", genderMale: "Masculino", genderNonBinary: "Não-binário",
 interestsLegend: "Interesses naturais",
 interestReading: "Leitura", interestSports: "Esportes", interestMusic: "Música", interestArt: "Arte",
 interestTravel: "Viagens", interestCooking: "Cozinhar", interestGaming: "Jogos", interestNature: "Natureza",
 interestTechnology: "Tecnologia", interestFitness: "Fitness", interestWriting: "Escrita", interestMovies: "Filmes/TV",
 cancelBtn: "Cancelar", createAccountBtn: "Criar Conta", continueBtn: "Continuar",
 youthPreview: "Você será registrado com um perfil Jovem.", adultPreview: "Você será registrado com um perfil Adulto.",
 errUsernameAgeRequired: "Usuário e idade são obrigatórios.", errUsernameTaken: "Esse nome de usuário já está em uso.",
 errPasswordTooShort: "A senha deve ter pelo menos 4 caracteres.", errPasswordsMismatch: "As senhas não coincidem.",
 errLoginIncorrect: "Usuário ou senha incorretos.",
 welcomeText: "Oi, {username} ({status})", youthLabel: "jovem", adultLabel: "adulto",
 tfaTitle: "Verifique que é você", tfaInstructions: "Toque nos números em ordem do menor ao maior.",
 tfaWordInstructions: "Selecione a palavra que corresponde à imagem.",
 tfaErrorMsg: "Não foi bem isso — aqui está um novo código. Tente novamente.", tfaVerifiedBtn: "Verificado — Continuar",
 tfaCodeInstructions: "Digite o código mostrado abaixo exatamente como aparece.", tfaCodePlaceholder: "Digite o código aqui", tfaVerifyBtn: "Verificar",
 aiSettingsTitle: "Reflexões de IA",
 aiSettingsDesc: "Adicione sua própria chave de API do Google Gemini para habilitar resumos diários e sugestões de recursos gerados por IA. Sua chave é armazenada apenas neste navegador, nunca enviada a nada além da API do Google.",
 lblGeminiKey: "Chave de API Gemini", geminiKeyPlaceholder: "Cole sua chave de API", saveKeyBtn: "Salvar Chave", keySavedMsg: "Chave de API salva.",
 calendarCardTitle: "Calendário do Diário", calendarCardDesc: "Escolha dias específicos do ano para dedicar à escrita.",
 calendarBtn: "Selecionar Dias", calendarDialogTitle: "Planeje Seus Dias de Escrita",
 calendarDialogDesc: "Clique em qualquer dia para marcá-lo como dedicado à escrita. Clique novamente para desmarcar.",
 closeBtn: "Fechar", plannedSummary: "{count} dia(s) planejados este mês",
 monthlyPlanTitle: "Seu Plano Mensal de Escrita",
 monthlyPlanIntro: "Parabéns pela sua primeira entrada! Seu plano mensal começa hoje, {date}. Quer planejar mais dias este mês?",
 monthlyPlanCta: "Escolher Meus Dias", gotItBtn: "Entendi",
 searchDialogTitle: "Pesquisar Suas Entradas", searchPlaceholder: "Pesquisar por palavra-chave...",
 searchNoResults: "Nenhuma entrada corresponde à sua pesquisa.",
 guestLimitTitle: "Salve Seu Progresso",
 guestLimitMessage: "Você atingiu o limite de 10 entradas para visitantes. Crie uma conta ou entre para continuar salvando suas reflexões.",
 notNowBtn: "Agora Não",
 profileTitle: "Meu Perfil", profileUsernameLabel: "Usuário", profileSurveyTitle: "Resultados da Pesquisa",
 profileNoSurvey: "Nenhuma pesquisa registrada para esta conta.",
 profilePasswordTitle: "Senha", changePasswordBtn: "Alterar Senha",
 currentPasswordLabel: "Senha Atual", newPasswordLabel: "Nova Senha",
 confirmNewPasswordLabel: "Confirmar Nova Senha", savePasswordBtn: "Salvar Senha",
 passwordChangedMsg: "Senha atualizada.",
 errCurrentPasswordIncorrect: "A senha atual está incorreta.",
 errNewPasswordMismatch: "As novas senhas não coincidem.",
 errNewPasswordTooShort: "A nova senha deve ter pelo menos 4 caracteres.",
 surveyAnswerYes: "Sim", surveyAnswerNo: "Não",
 profilePictureLabel: "Foto de Perfil", uploadPhotoBtn: "Enviar Foto",
 errAvatarTooLarge: "Por favor, escolha uma imagem menor que 2MB.",
 homeTaglineDark: "Acompanhe seus humores. Reflita sobre seus dias. Cresça no seu ritmo.",
 homeTaglineLight: "Já escreve conosco? Bem-vindo de volta.",
 continueAsGuest: "Continuar como Visitante",
 lightModeBtn: "Claro", darkModeBtn: "Escuro",
 musicOnBtn: "Parar Música", musicOffBtn: "Tocar Música",
 readAloudBtn: "Ler em Voz Alta", stopReadingBtn: "Parar Leitura",
 progressSummary: "{count} de {target} entradas escritas esta {period}.", periodDay: "dia", periodWeek: "semana",
 guestCounterTitle: "Entradas Gratuitas", guestCounterSummary: "{count} de {limit} entradas gratuitas usadas. Cadastre-se para continuar.",
 resetConfirmTitle: "Novo Começo",
 resetConfirmMessage: "Este diário tem uma nova aparência. Quer apagar as entradas escritas antes desta atualização, ou mantê-las?",
 resetConfirmKeepBtn: "Manter Minhas Entradas", resetConfirmClearBtn: "Apagar Entradas",
 timeFrameHintPreferred: "Agora é {now}. Seu(s) período(s) preferido(s) para escrever: {prefs}.",
 timeFrameHintGood: "Agora é {now} — um bom momento para escrever, com base nas suas preferências.",
 emotion_Joy: "Alegria", emotion_Gratitude: "Gratidão", emotion_Calm: "Calma", emotion_Sadness: "Tristeza",
 emotion_Anxiety: "Ansiedade", emotion_Anger: "Raiva", emotion_Stress: "Estresse", emotion_Neutral: "Neutro",
 strategies_Joy: [
 "Anote o que tornou este momento bom, para poder recriá-lo.",
 "Compartilhe esse sentimento com alguém próximo a você.",
 "Aproveite por um minuto antes de seguir para a próxima tarefa.",
 ],
 strategies_Gratitude: [
 "Adicione um item a uma lista de gratidão mantida junto a este diário.",
 "Diga à pessoa envolvida que você a aprecia.",
 "Perceba como isso se sente no corpo — nomeie para reconhecer de novo.",
 ],
 strategies_Calm: [
 "Anote quais condições levaram a essa calma — proteja essa rotina.",
 "Use esse momento estável para planejar algo que você tem postergado.",
 "Alguns minutos de respiração lenta podem prolongar esse estado.",
 ],
 strategies_Sadness: [
 "Permita o sentimento sem julgá-lo — tristeza é informação, não um defeito.",
 "Entre em contato com alguém de confiança, mesmo que com uma mensagem curta.",
 "Faça algo pequeno e gentil por você hoje (caminhada, chá, descanso).",
 "Se persistir quase todos os dias por duas semanas ou mais, considere falar com um profissional.",
 ],
 strategies_Anxiety: [
 "Tente o exercício 5-4-3-2-1: 5 coisas que você vê, 4 que ouve, 3 que toca, 2 que sente o cheiro, 1 que saboreia.",
 "Anote a preocupação específica, depois uma pequena ação possível.",
 "Respiração quadrada: inspire 4s, segure 4s, expire 4s, segure 4s, repita por 2 minutos.",
 "Limite rolagem/notícias noturnas se estiverem alimentando a preocupação.",
 ],
 strategies_Anger: [
 "Pause antes de responder ao que provocou isso — 10 respirações lentas primeiro.",
 "Escreva a versão sem filtro em particular, depois uma versão mais calma que você realmente diria.",
 "Liberação física ajuda: uma caminhada rápida ou alongamento antes de decidir o que fazer.",
 ],
 strategies_Stress: [
 "Escolha a tarefa mais urgente e ignore o resto pela próxima hora.",
 "Faça uma pausa de 5 minutos longe das telas.",
 "Anote tudo o que está em sua mente, depois classifique em 'hoje', 'depois' e 'não é meu de carregar'.",
 "Verifique seu sono das últimas duas noites — o cansaço amplifica o estresse.",
 ],
 strategies_Neutral: [
 "Nenhuma emoção forte detectada — está tudo bem. Tente adicionar mais detalhes na próxima vez.",
 "Reflita sobre um momento específico de hoje, bom ou ruim, e como ele fez você se sentir.",
 ],
 },

 de: {
 appTitle: "Kanal Du", langBtnLabel: "Sprache", themeBtnLabel: "Design",
 themeLight: "Hell", themeDark: "Dunkel", themeInvert: "Fotonegativ", themeMulticolor: "Mehrfarbig",
 signUpBtn: "Registrieren", logInBtn: "Anmelden", logOutBtn: "Abmelden",
 tabDashboard: "Übersicht", tabWrite: "Schreiben", tabHistory: "Verlauf & Reflexion", tabSettings: "Einstellungen",
 dashboardWelcome: "Willkommen zurück", dashboardSubtitle: "Ein schneller Blick auf Ihr Tagebuch und ein kosmischer kleiner Ort zum Schreiben.",
 statTotalEntries: "Einträge Gesamt", statStreak: "Tage in Folge", statTopEmotion: "Häufigste Emotion",
 quickEntryTitle: "Schnelleintrag", tabCommunity: "Community", communityTitle: "Community",
 communityDesc: "Ein lokaler Demo-Chatraum — das sind Beispiel-Begleiter auf diesem Gerät, keine echten Personen auf anderen Installationen.",
 messagePlaceholder: "Nachricht eingeben...", sendBtn: "Senden", noMessagesYet: "Noch keine Nachrichten — sag Hallo!",
 captionToggleLabel: "Live-Untertitel beim Sprechen anzeigen (für gehörlose/schwerhörige Nutzer)",
 progressTitle: "Heutiger Fortschritt", newEntryTitle: "Neuer Eintrag",
 entryPlaceholder: "Wie fühlst du dich? Was ist heute passiert?", saveEntryBtn: "Eintrag speichern",
 entryAiDesc: "Schreiben Sie über Ihren Tag in den zutreffenden Abschnitten. Ein KI-Assistent liest Ihre Worte und spiegelt sie Ihnen wider.",
 entryMorningLabel: "Morgen", entryMorningPlaceholder: "Wie war Ihr Morgen?",
 entryAfternoonLabel: "Nachmittag", entryAfternoonPlaceholder: "Wie war Ihr Nachmittag?",
 entryNightLabel: "Nacht", entryNightPlaceholder: "Wie ist der Abend ausgeklungen?",
 generateReflectionBtn: "Reflexion erstellen", aiLoadingMsg: "Reflektiere über Ihren Tag…",
 missingApiKeyMsg: "Fügen Sie in den Einstellungen einen Gemini-API-Schlüssel hinzu, um KI-Reflexionen zu erstellen.",
 aiRequestFailedMsg: "Beim Kontaktieren des KI-Assistenten ist etwas schiefgelaufen. Bitte versuchen Sie es erneut.",
 noSummaryMsg: "Noch nichts zum Zusammenfassen.",
 aiResourcesTitle: "Ressourcen, die helfen könnten", aiResourcesDisclaimer: "KI-Vorschlag, kein Ersatz für professionelle Unterstützung.",
 favoriteResourceLabel: "Diese Ressource favorisieren", noFavoritesMsg: "Sie haben noch keine Ressourcen favorisiert.",
 reflectionTitle: "Reflexion zu diesem Eintrag", predominantLabel: "Vorherrschende Emotion erkannt:",
 filterTitle: "Filter", timeOfDayLabel: "Tageszeit:",
 timeAll: "Alle", timeMorning: "Morgen", timeAfternoon: "Nachmittag", timeEvening: "Abend", timeNight: "Nacht", timeDay: "Ganzer Tag",
 emotionTrendTitle: "Emotionstrend", allEntriesTitle: "Alle Einträge",
 emotionLibraryTitle: "Emotions-Bibliothek", emotionLibraryDesc: "Durchsuchen Sie Ihre früheren Einträge, gruppiert nach der darin erkannten Emotion.",
 noEntriesYet: "Noch keine Einträge.", nothingToChart: "Noch nichts zum Anzeigen.",
 tabMotivation: "Motivation", motivationQuoteTitle: "Tägliche Motivation", newQuoteBtn: "Neues Zitat",
 motivationTipsTitle: "Hilfreiche Tipps", motivationResourcesTitle: "Weiter Wachsen",
 motivationResourcesDesc: "Ein paar sanfte Ideen, um Schwung aufzubauen, wann immer Sie einen Anstoß brauchen.",
 motivationLibraryTitle: "Meine Bibliothek", motivationLibraryDesc: "Ressourcen, die Sie aus Ihren KI-Reflexionen favorisiert haben.",
 motivationTips: [
 "Beginnen Sie mit einer kleinen Aufgabe — Schwung entsteht durch Handeln, nicht umgekehrt.",
 "Feiern Sie kleine Erfolge, nicht nur die großen.",
 "Bewegen Sie sich ein paar Minuten — das verändert Ihre Stimmung mehr, als Sie denken.",
 "Wenden Sie sich heute an eine Person, der Sie vertrauen.",
 "Schreiben Sie drei Dinge auf, für die Sie dankbar sind.",
 "Teilen Sie große Ziele in den kleinstmöglichen nächsten Schritt.",
 "Ruhe ist auch produktiv — überspringen Sie sie nicht.",
 ],
 motivationResources: [
 "Schauen Sie sich einen alten Eintrag an und erkennen Sie, wie weit Sie gekommen sind.",
 "Setzen Sie sich ein kleines, konkretes Ziel für diese Woche.",
 "Probieren Sie ein neues Hobby für nur 15 Minuten aus.",
 "Lesen oder hören Sie etwas, das Sie inspiriert.",
 "Planen Sie eine kleine Belohnung für etwas Schwieriges.",
 "Prüfen Sie Ihre Dashboard-Serie — Beständigkeit schlägt Intensität.",
 ],
 tabInsight: "Einblick", insightTitle: "Entscheidungs-Einblick",
 insightIntro: "Beantworten Sie eine Reihe offener Szenarien zu Job, Familie, Schule, Freunden und Ehe — so, wie Sie wirklich reagieren würden. Am Ende erhalten Sie eine reflektierende Zusammenfassung der emotionalen Tönung Ihrer Antworten. Dies ist kein klinischer Persönlichkeitstest, nur ein Spiegel zur Selbstreflexion.",
 startInsightBtn: "Start", insightResponsePlaceholder: "Wie würden Sie reagieren?",
 nextBtn: "Weiter", finishBtn: "Fertig", retakeInsightBtn: "Wiederholen",
 insightSummaryTitle: "Ihre Zusammenfassung", insightNoResponses: "Keine Antworten aufgezeichnet.",
 insightScenariosAnswered: "Beantwortete Szenarien", insightTopTone: "Häufigste Emotionale Tönung",
 insightAvgLength: "Durchschnittliche Antwortlänge (Zeichen)", insightByCategory: "Nach Kategorie",
 prefTimeFrameTitle: "Bevorzugte Tageszeit(en)",
 prefTimeFrameDesc: "Wählen Sie, wann am Tag Sie erinnert werden möchten zu schreiben.",
 writingFreqTitle: "Schreibhäufigkeit", writingFreqDesc: "Wie viele Einträge möchten Sie schreiben?",
 perDay: "pro Tag", perWeek: "pro Woche", saveSettingsBtn: "Einstellungen speichern", settingsSavedMsg: "Einstellungen gespeichert.",
 signupTitle: "Konto erstellen", loginTitle: "Anmelden",
 lblUsername: "Benutzername", lblPassword: "Passwort", lblConfirmPassword: "Passwort bestätigen", lblAge: "Alter",
 lblGender: "Geschlecht", lblLocation: "Standort", optionalTag: "(optional)", locationPlaceholder: "Stadt, Land",
 genderPreferNot: "Keine Angabe", genderFemale: "Weiblich", genderMale: "Männlich", genderNonBinary: "Nicht-binär",
 interestsLegend: "Natürliche Interessen",
 interestReading: "Lesen", interestSports: "Sport", interestMusic: "Musik", interestArt: "Kunst",
 interestTravel: "Reisen", interestCooking: "Kochen", interestGaming: "Gaming", interestNature: "Natur",
 interestTechnology: "Technologie", interestFitness: "Fitness", interestWriting: "Schreiben", interestMovies: "Filme/TV",
 cancelBtn: "Abbrechen", createAccountBtn: "Konto erstellen", continueBtn: "Weiter",
 youthPreview: "Sie werden mit einem Jugend-Profil registriert.", adultPreview: "Sie werden mit einem Erwachsenen-Profil registriert.",
 errUsernameAgeRequired: "Benutzername und Alter sind erforderlich.", errUsernameTaken: "Dieser Benutzername ist bereits vergeben.",
 errPasswordTooShort: "Das Passwort muss mindestens 4 Zeichen haben.", errPasswordsMismatch: "Die Passwörter stimmen nicht überein.",
 errLoginIncorrect: "Falscher Benutzername oder Passwort.",
 welcomeText: "Hallo, {username} ({status})", youthLabel: "Jugend", adultLabel: "Erwachsen",
 tfaTitle: "Bestätigen Sie, dass Sie es sind", tfaInstructions: "Tippen Sie die Zahlen in aufsteigender Reihenfolge an.",
 tfaWordInstructions: "Wählen Sie das Wort, das zum Bild passt.",
 tfaErrorMsg: "Nicht ganz — hier ist ein neuer Code. Versuchen Sie es erneut.", tfaVerifiedBtn: "Verifiziert — Weiter",
 tfaCodeInstructions: "Geben Sie den unten angezeigten Code genauso ein, wie er erscheint.", tfaCodePlaceholder: "Code hier eingeben", tfaVerifyBtn: "Überprüfen",
 aiSettingsTitle: "KI-Reflexionen",
 aiSettingsDesc: "Fügen Sie Ihren eigenen Google-Gemini-API-Schlüssel hinzu, um KI-generierte tägliche Zusammenfassungen und Ressourcenvorschläge zu aktivieren. Ihr Schlüssel wird nur in diesem Browser gespeichert und nirgendwohin außer an die Google-API gesendet.",
 lblGeminiKey: "Gemini-API-Schlüssel", geminiKeyPlaceholder: "Fügen Sie Ihren API-Schlüssel ein", saveKeyBtn: "Schlüssel speichern", keySavedMsg: "API-Schlüssel gespeichert.",
 calendarCardTitle: "Tagebuch-Kalender", calendarCardDesc: "Wählen Sie bestimmte Tage im Jahr, die Sie dem Schreiben widmen möchten.",
 calendarBtn: "Tage Auswählen", calendarDialogTitle: "Planen Sie Ihre Schreibtage",
 calendarDialogDesc: "Klicken Sie auf einen Tag, um ihn als Schreibtag zu markieren. Erneut klicken zum Entmarkieren.",
 closeBtn: "Schließen", plannedSummary: "{count} Tag(e) diesen Monat geplant",
 monthlyPlanTitle: "Ihr Monatlicher Schreibplan",
 monthlyPlanIntro: "Glückwunsch zu Ihrem ersten Eintrag! Ihr Monatsplan beginnt heute, {date}. Möchten Sie weitere Tage diesen Monat einplanen?",
 monthlyPlanCta: "Meine Tage Wählen", gotItBtn: "Verstanden",
 searchDialogTitle: "Einträge Durchsuchen", searchPlaceholder: "Nach Stichwort suchen...",
 searchNoResults: "Keine Einträge entsprechen Ihrer Suche.",
 guestLimitTitle: "Fortschritt Speichern",
 guestLimitMessage: "Sie haben das Limit von 10 Einträgen für Gäste erreicht. Erstellen Sie ein Konto oder melden Sie sich an, um Ihre Reflexionen weiter zu speichern.",
 notNowBtn: "Nicht Jetzt",
 profileTitle: "Mein Profil", profileUsernameLabel: "Benutzername", profileSurveyTitle: "Umfrageergebnisse",
 profileNoSurvey: "Keine Umfrage für dieses Konto gespeichert.",
 profilePasswordTitle: "Passwort", changePasswordBtn: "Passwort Ändern",
 currentPasswordLabel: "Aktuelles Passwort", newPasswordLabel: "Neues Passwort",
 confirmNewPasswordLabel: "Neues Passwort Bestätigen", savePasswordBtn: "Passwort Speichern",
 passwordChangedMsg: "Passwort aktualisiert.",
 errCurrentPasswordIncorrect: "Aktuelles Passwort ist falsch.",
 errNewPasswordMismatch: "Die neuen Passwörter stimmen nicht überein.",
 errNewPasswordTooShort: "Das neue Passwort muss mindestens 4 Zeichen haben.",
 surveyAnswerYes: "Ja", surveyAnswerNo: "Nein",
 profilePictureLabel: "Profilbild", uploadPhotoBtn: "Foto Hochladen",
 errAvatarTooLarge: "Bitte wählen Sie ein Bild kleiner als 2 MB.",
 homeTaglineDark: "Verfolgen Sie Ihre Stimmungen. Reflektieren Sie Ihre Tage. Erkunden Sie Ihr Universum in Ihrem eigenen Tempo.",
 homeTaglineLight: "Schreiben Sie schon mit uns? Willkommen zurück.",
 continueAsGuest: "Als Gast Fortfahren",
 lightModeBtn: "Hell", darkModeBtn: "Dunkel",
 musicOnBtn: "Musik Stoppen", musicOffBtn: "Musik Abspielen",
 readAloudBtn: "Vorlesen", stopReadingBtn: "Vorlesen Stoppen",
 surveyTitle: "Ein Paar Kurze Fragen",
 surveyDisclaimer: "Dies ist keine klinische Bewertung, und Ihre Antworten bleiben privat auf diesem Gerät. Sie helfen nur, die App auf Sie anzupassen. Wenn Sie sich in einer Krise befinden, wenden Sie sich bitte an eine Fachperson für psychische Gesundheit oder den lokalen Notdienst.",
 surveyHint: "Bitte beantworten Sie jede Frage, bevor Sie fortfahren.",
 surveyCompleteBtn: "Abschließen",
 surveyYes: "Ja", surveyNo: "Nein",
 surveyQuestions: [
 { type: "yesno", text: "Fühlen Sie sich im Allgemeinen mit Ihrem aktuellen Wohlbefinden zufrieden?" },
 { type: "yesno", text: "Haben Sie jemals Unterstützung von einer Fachperson für psychische Gesundheit (Therapeut, Berater usw.) gesucht?" },
 { type: "yesno", text: "Haben Sie das Gefühl, Menschen zu haben, an die Sie sich wenden können, wenn es Ihnen schwerfällt?" },
 { type: "yesno", text: "Fühlen Sie sich oft von Ihren Emotionen überwältigt?" },
 { type: "yesno", text: "Haben Sie jemals eine Erfahrung gemacht, die Sie als traumatisch bezeichnen würden?" },
 { type: "yesno", text: "Haben Sie das Gefühl, gesunde Wege zu haben, mit Stress umzugehen?" },
 { type: "yesno", text: "Erleben Sie manchmal Symptome wie Schlafstörungen, rasende Gedanken oder Flashbacks im Zusammenhang mit einem vergangenen Ereignis?" },
 { type: "yesno", text: "Verbringen Sie regelmäßig Zeit mit einem Hobby oder einer Aktivität, die Ihnen wirklich Freude macht?" },
 { type: "yesno", text: "Würden Sie sagen, dass kreative Aktivitäten (Kunst, Musik, Schreiben, Handwerk usw.) eine bedeutende Rolle in Ihrem Leben spielen?" },
 { type: "yesno", text: "Möchten Sie, dass diese App gelegentlich Selbstfürsorge-Tipps basierend auf Ihren Reflexionen vorschlägt?" },
 { type: "text", text: "Was ist etwas, das Sie gerne in Ihrer Freizeit tun?" },
 { type: "text", text: "Gibt es noch etwas darüber, wie Sie sich in letzter Zeit gefühlt haben, das Sie mitteilen möchten?" },
 ],
 progressSummary: "{count} von {target} Einträgen diese {period} geschrieben.", periodDay: "Tag", periodWeek: "Woche",
 guestCounterTitle: "Kostenlose Einträge", guestCounterSummary: "{count} von {limit} kostenlosen Einträgen genutzt. Registrieren Sie sich, um weiter zu speichern.",
 resetConfirmTitle: "Neuanfang",
 resetConfirmMessage: "Dieses Tagebuch hat ein neues Aussehen. Möchten Sie Einträge vor diesem Update löschen oder behalten?",
 resetConfirmKeepBtn: "Einträge Behalten", resetConfirmClearBtn: "Einträge Löschen",
 timeFrameHintPreferred: "Es ist gerade {now}. Ihre bevorzugte(n) Schreibzeit(en): {prefs}.",
 timeFrameHintGood: "Es ist gerade {now} — laut Ihren Präferenzen eine gute Zeit zum Schreiben.",
 emotion_Joy: "Freude", emotion_Gratitude: "Dankbarkeit", emotion_Calm: "Ruhe", emotion_Sadness: "Traurigkeit",
 emotion_Anxiety: "Angst", emotion_Anger: "Wut", emotion_Stress: "Stress", emotion_Neutral: "Neutral",
 strategies_Joy: [
 "Schreiben Sie auf, was diesen Moment gut gemacht hat, um ihn wiederholen zu können.",
 "Teilen Sie dieses Gefühl mit jemandem, der Ihnen nahesteht.",
 "Genießen Sie es einen Moment, bevor Sie weitermachen.",
 ],
 strategies_Gratitude: [
 "Fügen Sie einer Dankbarkeitsliste neben diesem Tagebuch einen Punkt hinzu.",
 "Sagen Sie der betreffenden Person, dass Sie sie schätzen.",
 "Bemerken Sie, wie sich dies körperlich anfühlt — benennen Sie es, um es wiederzuerkennen.",
 ],
 strategies_Calm: [
 "Notieren Sie, was zu dieser Ruhe geführt hat — schützen Sie diese Routine.",
 "Nutzen Sie diesen stabilen Moment, um etwas Aufgeschobenes zu planen.",
 "Ein paar Minuten langsames Atmen können diesen Zustand verlängern.",
 ],
 strategies_Sadness: [
 "Lassen Sie das Gefühl zu, ohne es zu bewerten — Traurigkeit ist Information, kein Fehler.",
 "Wenden Sie sich an eine vertraute Person, auch nur mit einer kurzen Nachricht.",
 "Tun Sie sich heute etwas Kleines, Sanftes Gutes (Spaziergang, Tee, Ruhe).",
 "Wenn dies fast täglich über zwei Wochen anhält, ziehen Sie professionelle Hilfe in Betracht.",
 ],
 strategies_Anxiety: [
 "Versuchen Sie die 5-4-3-2-1-Übung: 5 Dinge sehen, 4 hören, 3 fühlen, 2 riechen, 1 schmecken.",
 "Schreiben Sie die genaue Sorge auf, dann einen kleinen möglichen Schritt.",
 "Box-Atmung: 4s einatmen, 4s halten, 4s ausatmen, 4s halten, 2 Minuten wiederholen.",
 "Begrenzen Sie nächtliches Scrollen/Nachrichten, wenn diese die Sorge schüren.",
 ],
 strategies_Anger: [
 "Pausieren Sie vor der Reaktion — zuerst 10 langsame Atemzüge.",
 "Schreiben Sie privat die ungefilterte Version, dann eine ruhigere, die Sie wirklich sagen würden.",
 "Körperliche Entladung hilft: ein zügiger Spaziergang oder Dehnen, bevor Sie entscheiden.",
 ],
 strategies_Stress: [
 "Wählen Sie die dringendste Aufgabe und ignorieren Sie den Rest für eine Stunde.",
 "Machen Sie eine 5-minütige Pause ohne Bildschirme.",
 "Schreiben Sie alles auf, was Sie beschäftigt, und sortieren Sie in 'heute', 'später' und 'nicht meine Sache'.",
 "Überprüfen Sie Ihren Schlaf der letzten zwei Nächte — Erschöpfung verstärkt Stress.",
 ],
 strategies_Neutral: [
 "Keine starke Emotion erkannt — das ist völlig in Ordnung. Fügen Sie nächstes Mal mehr Details hinzu.",
 "Denken Sie über einen bestimmten Moment heute nach, gut oder schlecht, und wie er sich anfühlte.",
 ],
 },

 it: {
 appTitle: "Canalizza Te", langBtnLabel: "Lingua", themeBtnLabel: "Tema",
 themeLight: "Chiaro", themeDark: "Scuro", themeInvert: "Fotonegativo", themeMulticolor: "Multicolore",
 signUpBtn: "Iscriviti", logInBtn: "Accedi", logOutBtn: "Esci",
 tabDashboard: "Pannello", tabWrite: "Scrivi", tabHistory: "Cronologia e Riflessione", tabSettings: "Impostazioni",
 dashboardWelcome: "Bentornato", dashboardSubtitle: "Un'occhiata rapida al tuo diario, e un piccolo spazio cosmico per scrivere.",
 statTotalEntries: "Voci Totali", statStreak: "Giorni di Fila", statTopEmotion: "Emozione Principale",
 quickEntryTitle: "Voce Rapida", tabCommunity: "Comunità", communityTitle: "Comunità",
 communityDesc: "Uno spazio demo locale per chattare — sono compagni di esempio su questo dispositivo, non persone reali su altre installazioni.",
 messagePlaceholder: "Scrivi un messaggio...", sendBtn: "Invia", noMessagesYet: "Ancora nessun messaggio — saluta!",
 captionToggleLabel: "Mostra sottotitoli in tempo reale mentre parli (per utenti sordi o con problemi di udito)",
 progressTitle: "Progresso di Oggi", newEntryTitle: "Nuova Voce",
 entryPlaceholder: "Come ti senti? Cosa è successo oggi?", saveEntryBtn: "Salva Voce",
 entryAiDesc: "Scrivi della tua giornata nelle sezioni pertinenti. Un assistente IA leggerà le tue parole e te le rifletterà.",
 entryMorningLabel: "Mattina", entryMorningPlaceholder: "Come è andata la tua mattina?",
 entryAfternoonLabel: "Pomeriggio", entryAfternoonPlaceholder: "Come è andato il tuo pomeriggio?",
 entryNightLabel: "Notte", entryNightPlaceholder: "Come si è conclusa la serata?",
 generateReflectionBtn: "Genera Riflessione", aiLoadingMsg: "Riflettendo sulla tua giornata…",
 missingApiKeyMsg: "Aggiungi una chiave API Gemini nelle Impostazioni per generare riflessioni con IA.",
 aiRequestFailedMsg: "Qualcosa è andato storto nel contattare l'assistente IA. Riprova.",
 noSummaryMsg: "Ancora nulla da riassumere.",
 aiResourcesTitle: "Risorse che potrebbero aiutare", aiResourcesDisclaimer: "Suggerito dall'IA, non sostituisce il supporto professionale.",
 favoriteResourceLabel: "Aggiungi questa risorsa ai preferiti", noFavoritesMsg: "Non hai ancora aggiunto risorse ai preferiti.",
 reflectionTitle: "Riflessione su questa voce", predominantLabel: "Emozione predominante rilevata:",
 filterTitle: "Filtro", timeOfDayLabel: "Momento della giornata:",
 timeAll: "Tutti", timeMorning: "Mattina", timeAfternoon: "Pomeriggio", timeEvening: "Sera", timeNight: "Notte", timeDay: "Giornata Intera",
 emotionTrendTitle: "Andamento Emotivo", allEntriesTitle: "Tutte le Voci",
 emotionLibraryTitle: "Libreria delle Emozioni", emotionLibraryDesc: "Sfoglia le tue voci passate raggruppate per l'emozione rilevata.",
 noEntriesYet: "Ancora nessuna voce.", nothingToChart: "Niente da mostrare ancora.",
 tabMotivation: "Motivazione", motivationQuoteTitle: "Motivazione Quotidiana", newQuoteBtn: "Nuova Citazione",
 motivationTipsTitle: "Consigli Utili", motivationResourcesTitle: "Continua a Crescere",
 motivationResourcesDesc: "Alcune idee gentili per costruire slancio, ogni volta che hai bisogno di una spinta.",
 motivationLibraryTitle: "La Mia Libreria", motivationLibraryDesc: "Risorse che hai aggiunto ai preferiti dalle tue riflessioni IA.",
 motivationTips: [
 "Inizia con un piccolo compito — lo slancio nasce dall'azione, non il contrario.",
 "Festeggia le piccole vittorie, non solo quelle grandi.",
 "Muovi il corpo per qualche minuto — cambia l'umore più di quanto pensi.",
 "Contatta oggi una persona di cui ti fidi.",
 "Scrivi tre cose per cui sei grato.",
 "Suddividi i grandi obiettivi nel più piccolo passo successivo possibile.",
 "Anche il riposo è produttivo — non saltarlo.",
 ],
 motivationResources: [
 "Rivedi una vecchia voce e nota quanta strada hai fatto.",
 "Fissa un piccolo obiettivo specifico per questa settimana.",
 "Prova un nuovo hobby per solo 15 minuti.",
 "Leggi o ascolta qualcosa che ti ispira.",
 "Pianifica una piccola ricompensa per aver finito qualcosa di difficile.",
 "Controlla la tua serie sul Pannello — la costanza vince sull'intensità.",
 ],
 tabInsight: "Approfondimento", insightTitle: "Approfondimento Decisionale",
 insightIntro: "Rispondi a una serie di scenari aperti su lavoro, famiglia, scuola, amici e matrimonio — come reagiresti davvero. Alla fine, riceverai un riepilogo riflessivo del tono emotivo delle tue risposte. Non è un test di personalità clinico, solo uno specchio per l'auto-riflessione.",
 startInsightBtn: "Inizia", insightResponsePlaceholder: "Come reagiresti?",
 nextBtn: "Avanti", finishBtn: "Termina", retakeInsightBtn: "Ripeti",
 insightSummaryTitle: "Il Tuo Riepilogo", insightNoResponses: "Nessuna risposta registrata.",
 insightScenariosAnswered: "Scenari Risposti", insightTopTone: "Tono Emotivo Più Comune",
 insightAvgLength: "Lunghezza Media della Risposta (caratteri)", insightByCategory: "Per Categoria",
 prefTimeFrameTitle: "Momento(i) Preferito(i)",
 prefTimeFrameDesc: "Scegli quando durante la giornata vorresti essere invitato a scrivere.",
 writingFreqTitle: "Frequenza di Scrittura", writingFreqDesc: "Quante voci vorresti scrivere?",
 perDay: "al giorno", perWeek: "a settimana", saveSettingsBtn: "Salva Impostazioni", settingsSavedMsg: "Impostazioni salvate.",
 signupTitle: "Crea il tuo account", loginTitle: "Accedi",
 lblUsername: "Nome utente", lblPassword: "Password", lblConfirmPassword: "Conferma Password", lblAge: "Età",
 lblGender: "Genere", lblLocation: "Posizione", optionalTag: "(opzionale)", locationPlaceholder: "Città, Paese",
 genderPreferNot: "Preferisco non dirlo", genderFemale: "Femminile", genderMale: "Maschile", genderNonBinary: "Non binario",
 interestsLegend: "Interessi naturali",
 interestReading: "Lettura", interestSports: "Sport", interestMusic: "Musica", interestArt: "Arte",
 interestTravel: "Viaggi", interestCooking: "Cucina", interestGaming: "Videogiochi", interestNature: "Natura",
 interestTechnology: "Tecnologia", interestFitness: "Fitness", interestWriting: "Scrittura", interestMovies: "Film/TV",
 cancelBtn: "Annulla", createAccountBtn: "Crea Account", continueBtn: "Continua",
 youthPreview: "Verrai registrato con un profilo Giovanile.", adultPreview: "Verrai registrato con un profilo Adulto.",
 errUsernameAgeRequired: "Nome utente ed età sono obbligatori.", errUsernameTaken: "Questo nome utente è già in uso.",
 errPasswordTooShort: "La password deve contenere almeno 4 caratteri.", errPasswordsMismatch: "Le password non corrispondono.",
 errLoginIncorrect: "Nome utente o password errati.",
 welcomeText: "Ciao, {username} ({status})", youthLabel: "giovane", adultLabel: "adulto",
 tfaTitle: "Verifica che sei tu", tfaInstructions: "Tocca i numeri in ordine dal più piccolo al più grande.",
 tfaWordInstructions: "Seleziona la parola che corrisponde all'immagine.",
 tfaErrorMsg: "Non proprio — ecco un nuovo codice. Riprova.", tfaVerifiedBtn: "Verificato — Continua",
 tfaCodeInstructions: "Digita il codice mostrato di seguito esattamente come appare.", tfaCodePlaceholder: "Digita qui il codice", tfaVerifyBtn: "Verifica",
 aiSettingsTitle: "Riflessioni IA",
 aiSettingsDesc: "Aggiungi la tua chiave API Google Gemini per abilitare riepiloghi giornalieri e suggerimenti di risorse generati dall'IA. La tua chiave è memorizzata solo in questo browser e non viene mai inviata altrove se non all'API di Google.",
 lblGeminiKey: "Chiave API Gemini", geminiKeyPlaceholder: "Incolla la tua chiave API", saveKeyBtn: "Salva Chiave", keySavedMsg: "Chiave API salvata.",
 calendarCardTitle: "Calendario del Diario", calendarCardDesc: "Scegli giorni specifici dell'anno da dedicare alla scrittura.",
 calendarBtn: "Seleziona Giorni", calendarDialogTitle: "Pianifica i Tuoi Giorni di Scrittura",
 calendarDialogDesc: "Clicca su un giorno per segnarlo come dedicato alla scrittura. Clicca di nuovo per deselezionarlo.",
 closeBtn: "Chiudi", plannedSummary: "{count} giorno/i pianificati questo mese",
 monthlyPlanTitle: "Il Tuo Piano Mensile di Scrittura",
 monthlyPlanIntro: "Congratulazioni per la tua prima voce! Il tuo piano mensile inizia oggi, {date}. Vuoi pianificare altri giorni questo mese?",
 monthlyPlanCta: "Scegli i Miei Giorni", gotItBtn: "Capito",
 searchDialogTitle: "Cerca nelle Tue Voci", searchPlaceholder: "Cerca per parola chiave...",
 searchNoResults: "Nessuna voce corrisponde alla tua ricerca.",
 guestLimitTitle: "Salva i Tuoi Progressi",
 guestLimitMessage: "Hai raggiunto il limite di 10 voci per gli ospiti. Crea un account o accedi per continuare a salvare le tue riflessioni.",
 notNowBtn: "Non Ora",
 profileTitle: "Il Mio Profilo", profileUsernameLabel: "Nome utente", profileSurveyTitle: "Risultati del Sondaggio",
 profileNoSurvey: "Nessun sondaggio registrato per questo account.",
 profilePasswordTitle: "Password", changePasswordBtn: "Cambia Password",
 currentPasswordLabel: "Password Attuale", newPasswordLabel: "Nuova Password",
 confirmNewPasswordLabel: "Conferma Nuova Password", savePasswordBtn: "Salva Password",
 passwordChangedMsg: "Password aggiornata.",
 errCurrentPasswordIncorrect: "La password attuale non è corretta.",
 errNewPasswordMismatch: "Le nuove password non corrispondono.",
 errNewPasswordTooShort: "La nuova password deve contenere almeno 4 caratteri.",
 surveyAnswerYes: "Sì", surveyAnswerNo: "No",
 profilePictureLabel: "Foto del Profilo", uploadPhotoBtn: "Carica Foto",
 errAvatarTooLarge: "Scegli un'immagine più piccola di 2MB.",
 homeTaglineDark: "Monitora i tuoi stati d'animo. Rifletti sui tuoi giorni. Esplora il tuo universo al tuo ritmo.",
 homeTaglineLight: "Scrivi già con noi? Bentornato.",
 continueAsGuest: "Continua come Ospite",
 lightModeBtn: "Chiaro", darkModeBtn: "Scuro",
 musicOnBtn: "Ferma Musica", musicOffBtn: "Riproduci Musica",
 readAloudBtn: "Leggi ad Alta Voce", stopReadingBtn: "Ferma Lettura",
 surveyTitle: "Alcune Domande Veloci",
 surveyDisclaimer: "Questa non è una valutazione clinica e le tue risposte rimangono private su questo dispositivo. Servono solo a personalizzare l'app per te. Se sei in crisi, contatta un professionista della salute mentale o i servizi di emergenza locali.",
 surveyHint: "Rispondi a ogni domanda prima di continuare.",
 surveyCompleteBtn: "Completa",
 surveyYes: "Sì", surveyNo: "No",
 surveyQuestions: [
 { type: "yesno", text: "Ti senti generalmente satisfatto del tuo benessere generale in questo momento?" },
 { type: "yesno", text: "Hai mai cercato il supporto di un professionista della salute mentale (terapista, consulente, ecc.)?" },
 { type: "yesno", text: "Senti di avere persone a cui rivolgerti quando sei in difficoltà?" },
 { type: "yesno", text: "Ti senti spesso sopraffatto dalle tue emozioni?" },
 { type: "yesno", text: "Hai mai vissuto un'esperienza che descriveresti come traumatica?" },
 { type: "yesno", text: "Senti di avere modi sani per affrontare lo stress?" },
 { type: "yesno", text: "A volte provi sintomi come difficoltà a dormire, pensieri accelerati o flashback legati a un evento passato?" },
 { type: "yesno", text: "Dedichi regolarmente del tempo a un hobby o un'attività che ti piace davvero?" },
 { type: "yesno", text: "Diresti che le attività creative (arte, musica, scrittura, artigianato, ecc.) giocano un ruolo significativo nella tua vita?" },
 { type: "yesno", text: "Vorresti che questa app suggerisse occasionalmente consigli di auto-cura basati sulle tue riflessioni?" },
 { type: "text", text: "Cosa ti piace fare nel tempo libero?" },
 { type: "text", text: "C'è qualcos'altro su come ti sei sentito ultimamente che vorresti condividere?" },
 ],
 progressSummary: "{count} di {target} voci scritte questa {period}.", periodDay: "giorno", periodWeek: "settimana",
 guestCounterTitle: "Voci Gratuite", guestCounterSummary: "{count} di {limit} voci gratuite usate. Registrati per continuare a salvare.",
 resetConfirmTitle: "Nuovo Inizio",
 resetConfirmMessage: "Questo diario ha un nuovo aspetto. Vuoi eliminare le voci scritte prima di questo aggiornamento, o mantenerle?",
 resetConfirmKeepBtn: "Mantieni le Mie Voci", resetConfirmClearBtn: "Elimina Voci",
 timeFrameHintPreferred: "Ora è {now}. Il/i tuo/i momento/i preferito/i per scrivere: {prefs}.",
 timeFrameHintGood: "Ora è {now} — un buon momento per scrivere, secondo le tue preferenze.",
 emotion_Joy: "Gioia", emotion_Gratitude: "Gratitudine", emotion_Calm: "Calma", emotion_Sadness: "Tristezza",
 emotion_Anxiety: "Ansia", emotion_Anger: "Rabbia", emotion_Stress: "Stress", emotion_Neutral: "Neutro",
 strategies_Joy: [
 "Scrivi cosa ha reso bello questo momento, per poterlo ricreare.",
 "Condividi questo sentimento con qualcuno a te caro.",
 "Assaporalo un minuto prima di passare al prossimo compito.",
 ],
 strategies_Gratitude: [
 "Aggiungi un elemento a una lista di gratitudine tenuta insieme a questo diario.",
 "Dì alla persona coinvolta che la apprezzi.",
 "Nota come questo si sente nel corpo — nominalo per riconoscerlo di nuovo.",
 ],
 strategies_Calm: [
 "Annota quali condizioni hanno portato a questa calma — proteggi quella routine.",
 "Usa questo momento stabile per pianificare qualcosa che hai rimandato.",
 "Pochi minuti di respirazione lenta possono prolungare questo stato.",
 ],
 strategies_Sadness: [
 "Permetti al sentimento di esistere senza giudicarlo — la tristezza è informazione, non un difetto.",
 "Contatta una persona di cui ti fidi, anche solo con un breve messaggio.",
 "Fai qualcosa di piccolo e gentile per te oggi (camminata, tè, riposo).",
 "Se persiste quasi ogni giorno per due settimane o più, considera di parlare con un professionista.",
 ],
 strategies_Anxiety: [
 "Prova l'esercizio 5-4-3-2-1: 5 cose che vedi, 4 che senti, 3 che tocchi, 2 che odori, 1 che assaggi.",
 "Scrivi la preoccupazione specifica, poi una piccola azione possibile.",
 "Respirazione quadrata: inspira 4s, trattieni 4s, espira 4s, trattieni 4s, ripeti per 2 minuti.",
 "Limita lo scrolling/notizie notturne se alimentano la preoccupazione.",
 ],
 strategies_Anger: [
 "Fai una pausa prima di rispondere a ciò che l'ha scatenato — prima 10 respiri lenti.",
 "Scrivi privatamente la versione non filtrata, poi una versione più calma che diresti davvero.",
 "Il rilascio fisico aiuta: una camminata veloce o stretching prima di decidere cosa fare.",
 ],
 strategies_Stress: [
 "Scegli il compito più urgente e ignora il resto per la prossima ora.",
 "Fai una pausa di 5 minuti lontano dagli schermi.",
 "Scrivi tutto ciò che hai in mente, poi ordina in 'oggi', 'dopo' e 'non spetta a me'.",
 "Controlla il tuo sonno delle ultime due notti — la stanchezza amplifica lo stress.",
 ],
 strategies_Neutral: [
 "Nessuna emozione forte rilevata — va benissimo. Prova ad aggiungere più dettagli la prossima volta.",
 "Rifletti su un momento specifico di oggi, buono o brutto, e su come ti ha fatto sentire.",
 ],
 },

 pl: {
 appTitle: "Kanał Ciebie", langBtnLabel: "Język", themeBtnLabel: "Motyw",
 themeLight: "Jasny", themeDark: "Ciemny", themeInvert: "Fotonegatyw", themeMulticolor: "Wielokolorowy",
 signUpBtn: "Zarejestruj się", logInBtn: "Zaloguj się", logOutBtn: "Wyloguj się",
 tabDashboard: "Panel", tabWrite: "Pisz", tabHistory: "Historia i Refleksja", tabSettings: "Ustawienia",
 dashboardWelcome: "Witaj ponownie", dashboardSubtitle: "Szybki przegląd Twojego dziennika i kosmiczne miejsce do pisania.",
 statTotalEntries: "Wszystkie Wpisy", statStreak: "Dni z Rzędu", statTopEmotion: "Najczęstsza Emocja",
 quickEntryTitle: "Szybki Wpis", tabCommunity: "Społeczność", communityTitle: "Społeczność",
 communityDesc: "Lokalna przestrzeń demo do czatu — to przykładowi towarzysze na tym urządzeniu, nie prawdziwe osoby na innych instalacjach.",
 messagePlaceholder: "Napisz wiadomość...", sendBtn: "Wyślij", noMessagesYet: "Jeszcze brak wiadomości — przywitaj się!",
 captionToggleLabel: "Pokazuj napisy na żywo podczas mówienia (dla osób niesłyszących/niedosłyszących)",
 progressTitle: "Dzisiejszy Postęp", newEntryTitle: "Nowy Wpis",
 entryPlaceholder: "Jak się czujesz? Co się dzisiaj wydarzyło?", saveEntryBtn: "Zapisz Wpis",
 entryAiDesc: "Napisz o swoim dniu w odpowiednich sekcjach. Asystent AI przeczyta Twoje słowa i odzwierciedli je.",
 entryMorningLabel: "Rano", entryMorningPlaceholder: "Jak minął Twój ranek?",
 entryAfternoonLabel: "Popołudnie", entryAfternoonPlaceholder: "Jak minęło Twoje popołudnie?",
 entryNightLabel: "Noc", entryNightPlaceholder: "Jak zakończył się wieczór?",
 generateReflectionBtn: "Wygeneruj Refleksję", aiLoadingMsg: "Analizowanie Twojego dnia…",
 missingApiKeyMsg: "Dodaj klucz API Gemini w Ustawieniach, aby generować refleksje AI.",
 aiRequestFailedMsg: "Coś poszło nie tak podczas łączenia z asystentem AI. Spróbuj ponownie.",
 noSummaryMsg: "Jeszcze nic do podsumowania.",
 aiResourcesTitle: "Zasoby, które mogą pomóc", aiResourcesDisclaimer: "Zasugerowane przez AI, nie zastępuje profesjonalnego wsparcia.",
 favoriteResourceLabel: "Dodaj ten zasób do ulubionych", noFavoritesMsg: "Nie masz jeszcze żadnych ulubionych zasobów.",
 reflectionTitle: "Refleksja nad tym wpisem", predominantLabel: "Wykryta dominująca emocja:",
 filterTitle: "Filtr", timeOfDayLabel: "Czas dnia:",
 timeAll: "Wszystkie", timeMorning: "Rano", timeAfternoon: "Popołudnie", timeEvening: "Wieczór", timeNight: "Noc", timeDay: "Cały Dzień",
 emotionTrendTitle: "Trend Emocjonalny", allEntriesTitle: "Wszystkie Wpisy",
 emotionLibraryTitle: "Biblioteka Emocji", emotionLibraryDesc: "Przeglądaj swoje wcześniejsze wpisy pogrupowane według wykrytej w nich emocji.",
 noEntriesYet: "Brak wpisów.", nothingToChart: "Jeszcze nic do wyświetlenia.",
 tabMotivation: "Motywacja", motivationQuoteTitle: "Codzienna Motywacja", newQuoteBtn: "Nowy Cytat",
 motivationTipsTitle: "Przydatne Wskazówki", motivationResourcesTitle: "Rozwijaj Się Dalej",
 motivationResourcesDesc: "Kilka delikatnych pomysłów na zbudowanie rozpędu, gdy potrzebujesz impulsu.",
 motivationLibraryTitle: "Moja Biblioteka", motivationLibraryDesc: "Zasoby, które dodałeś do ulubionych z refleksji AI.",
 motivationTips: [
 "Zacznij od jednego małego zadania — rozpęd powstaje z działania, nie odwrotnie.",
 "Świętuj małe sukcesy, nie tylko duże.",
 "Poruszaj ciałem na kilka minut — to zmienia nastrój bardziej, niż myślisz.",
 "Skontaktuj się dzisiaj z jedną osobą, której ufasz.",
 "Zapisz trzy rzeczy, za które jesteś wdzięczny.",
 "Podziel duże cele na najmniejszy możliwy kolejny krok.",
 "Odpoczynek też jest produktywny — nie pomijaj go.",
 ],
 motivationResources: [
 "Wróć do starego wpisu i zauważ, jak daleko zaszedłeś.",
 "Wyznacz jeden mały, konkretny cel na ten tydzień.",
 "Wypróbuj nowe hobby na zaledwie 15 minut.",
 "Przeczytaj lub posłuchaj czegoś, co Cię inspiruje.",
 "Zaplanuj małą nagrodę za zakończenie czegoś trudnego.",
 "Sprawdź swoją serię na Panelu — konsekwencja wygrywa z intensywnością.",
 ],
 tabInsight: "Wgląd", insightTitle: "Wgląd w Decyzje",
 insightIntro: "Odpowiedz na serię otwartych scenariuszy dotyczących pracy, rodziny, szkoły, przyjaciół i małżeństwa — tak, jak naprawdę byś zareagował. Po zakończeniu otrzymasz refleksyjne podsumowanie tonu emocjonalnego Twoich odpowiedzi. To nie jest kliniczny test osobowości, tylko zwierciadło do autorefleksji.",
 startInsightBtn: "Start", insightResponsePlaceholder: "Jak byś zareagował?",
 nextBtn: "Dalej", finishBtn: "Zakończ", retakeInsightBtn: "Powtórz",
 insightSummaryTitle: "Twoje Podsumowanie", insightNoResponses: "Brak zapisanych odpowiedzi.",
 insightScenariosAnswered: "Odpowiedziane Scenariusze", insightTopTone: "Najczęstszy Ton Emocjonalny",
 insightAvgLength: "Średnia Długość Odpowiedzi (znaki)", insightByCategory: "Według Kategorii",
 prefTimeFrameTitle: "Preferowany Czas (Czasy)",
 prefTimeFrameDesc: "Wybierz, kiedy w ciągu dnia chciałbyś otrzymać przypomnienie o pisaniu.",
 writingFreqTitle: "Częstotliwość Pisania", writingFreqDesc: "Ile wpisów chciałbyś napisać?",
 perDay: "dziennie", perWeek: "tygodniowo", saveSettingsBtn: "Zapisz Ustawienia", settingsSavedMsg: "Ustawienia zapisane.",
 signupTitle: "Utwórz konto", loginTitle: "Logowanie",
 lblUsername: "Nazwa użytkownika", lblPassword: "Hasło", lblConfirmPassword: "Potwierdź Hasło", lblAge: "Wiek",
 lblGender: "Płeć", lblLocation: "Lokalizacja", optionalTag: "(opcjonalnie)", locationPlaceholder: "Miasto, Kraj",
 genderPreferNot: "Nie chcę podawać", genderFemale: "Kobieta", genderMale: "Mężczyzna", genderNonBinary: "Niebinarna",
 interestsLegend: "Naturalne zainteresowania",
 interestReading: "Czytanie", interestSports: "Sport", interestMusic: "Muzyka", interestArt: "Sztuka",
 interestTravel: "Podróże", interestCooking: "Kucharzenie", interestGaming: "Gry", interestNature: "Natura",
 interestTechnology: "Technologia", interestFitness: "Fitness", interestWriting: "Pisanie", interestMovies: "Filmy/TV",
 cancelBtn: "Anuluj", createAccountBtn: "Utwórz Konto", continueBtn: "Dalej",
 youthPreview: "Zostaniesz zarejestrowany z profilem Młodzieżowym.", adultPreview: "Zostaniesz zarejestrowany z profilem Dorosłym.",
 errUsernameAgeRequired: "Nazwa użytkownika i wiek są wymagane.", errUsernameTaken: "Ta nazwa użytkownika jest już zajęta.",
 errPasswordTooShort: "Hasło musi mieć co najmniej 4 znaki.", errPasswordsMismatch: "Hasła nie są zgodne.",
 errLoginIncorrect: "Nieprawidłowa nazwa użytkownika lub hasło.",
 welcomeText: "Cześć, {username} ({status})", youthLabel: "młodzież", adultLabel: "dorosły",
 tfaTitle: "Potwierdź, że to Ty", tfaInstructions: "Dotykaj liczb w porządku od najmniejszej do największej.",
 tfaWordInstructions: "Wybierz słowo, które odpowiada obrazkowi.",
 tfaErrorMsg: "Nie do końca — tu jest nowy kod. Spróbuj ponownie.", tfaVerifiedBtn: "Zweryfikowano — Dalej",
 tfaCodeInstructions: "Wpisz poniższy kod dokładnie tak, jak się wyświetla.", tfaCodePlaceholder: "Wpisz tutaj kod", tfaVerifyBtn: "Zweryfikuj",
 aiSettingsTitle: "Refleksje AI",
 aiSettingsDesc: "Dodaj własny klucz API Google Gemini, aby włączyć generowane przez AI codzienne podsumowania i propozycje zasobów. Twój klucz jest przechowywany tylko w tej przeglądarce i nigdzie nie jest wysyłany poza API Google.",
 lblGeminiKey: "Klucz API Gemini", geminiKeyPlaceholder: "Wklej swój klucz API", saveKeyBtn: "Zapisz Klucz", keySavedMsg: "Klucz API zapisany.",
 calendarCardTitle: "Kalendarz Dziennika", calendarCardDesc: "Wybierz konkretne dni w roku, które chcesz poświęcić na pisanie.",
 calendarBtn: "Wybierz Dni", calendarDialogTitle: "Zaplanuj Swoje Dni Pisania",
 calendarDialogDesc: "Kliknij dowolny dzień, aby oznaczyć go jako dzień poświęcony pisaniu. Kliknij ponownie, aby odznaczyć.",
 closeBtn: "Zamknij", plannedSummary: "{count} dzień/dni zaplanowanych w tym miesiącu",
 monthlyPlanTitle: "Twój Miesięczny Plan Pisania",
 monthlyPlanIntro: "Gratulacje za pierwszy wpis! Twój miesięczny plan zaczyna się dzisiaj, {date}. Chcesz zaplanować więcej dni w tym miesiącu?",
 monthlyPlanCta: "Wybierz Moje Dni", gotItBtn: "Rozumiem",
 searchDialogTitle: "Przeszukaj Swoje Wpisy", searchPlaceholder: "Szukaj po słowie kluczowym...",
 searchNoResults: "Żaden wpis nie odpowiada Twojemu wyszukiwaniu.",
 guestLimitTitle: "Zapisz Swój Postęp",
 guestLimitMessage: "Osiągnąłeś limit 10 wpisów dla gości. Utwórz konto lub zaloguj się, aby dalej zapisywać swoje refleksje.",
 notNowBtn: "Nie Teraz",
 profileTitle: "Mój Profil", profileUsernameLabel: "Nazwa użytkownika", profileSurveyTitle: "Wyniki Ankiety",
 profileNoSurvey: "Brak zapisanej ankiety dla tego konta.",
 profilePasswordTitle: "Hasło", changePasswordBtn: "Zmień Hasło",
 currentPasswordLabel: "Aktualne Hasło", newPasswordLabel: "Nowe Hasło",
 confirmNewPasswordLabel: "Potwierdź Nowe Hasło", savePasswordBtn: "Zapisz Hasło",
 passwordChangedMsg: "Hasło zaktualizowane.",
 errCurrentPasswordIncorrect: "Aktualne hasło jest nieprawidłowe.",
 errNewPasswordMismatch: "Nowe hasła nie są zgodne.",
 errNewPasswordTooShort: "Nowe hasło musi mieć co najmniej 4 znaki.",
 surveyAnswerYes: "Tak", surveyAnswerNo: "Nie",
 profilePictureLabel: "Zdjęcie Profilowe", uploadPhotoBtn: "Wgraj Zdjęcie",
 errAvatarTooLarge: "Wybierz obraz mniejszy niż 2MB.",
 homeTaglineDark: "Śledź swoje nastroje. Reflektuj nad swoimi dniami. Eksploruj swój wszechświat w swoim tempie.",
 homeTaglineLight: "Już piszesz z nami? Witaj ponownie.",
 continueAsGuest: "Kontynuuj jako Gość",
 lightModeBtn: "Jasny", darkModeBtn: "Ciemny",
 musicOnBtn: "Zatrzymaj Muzykę", musicOffBtn: "Odtwórz Muzykę",
 readAloudBtn: "Czytaj na Głos", stopReadingBtn: "Zatrzymaj Czytanie",
 surveyTitle: "Kilka Krótkich Pytań",
 surveyDisclaimer: "To nie jest ocena kliniczna, a Twoje odpowiedzi pozostają prywatne na tym urządzeniu. Pomagają tylko dostosować aplikację do Ciebie. Jeśli jesteś w kryzysie, skontaktuj się ze specjalistą zdrowia psychicznego lub lokalnymi służbami ratunkowymi.",
 surveyHint: "Odpowiedz na każde pytanie, aby kontynuować.",
 surveyCompleteBtn: "Zakończ",
 surveyYes: "Tak", surveyNo: "Nie",
 surveyQuestions: [
 { type: "yesno", text: "Czy ogólnie czujesz się usatysfakcjonowany swoim obecnym samopoczuciem?" },
 { type: "yesno", text: "Czy szukałeś kiedyś wsparcia specjalisty zdrowia psychicznego (terapeuty, doradcy itp.)?" },
 { type: "yesno", text: "Czy czujesz, że masz ludzi, do których możesz się zwrócić, gdy zmagasz się z trudnościami?" },
 { type: "yesno", text: "Czy często czujesz się przytłoczony swoimi emocjami?" },
 { type: "yesno", text: "Czy przeżyłeś kiedyś doświadczenie, które opisałbyś jako traumatyczne?" },
 { type: "yesno", text: "Czy czujesz, że masz zdrowe sposoby radzenia sobie ze stresem?" },
 { type: "yesno", text: "Czy czasami doświadczasz objawów takich jak problemy ze snem, gonitwa myśli lub flashbacki związane z minionym wydarzeniem?" },
 { type: "yesno", text: "Czy regularnie spędzasz czas na hobby lub aktywności, którą naprawdę lubisz?" },
 { type: "yesno", text: "Czy powiedziałbyś, że zajęcia kreatywne (sztuka, muzyka, pisanie, rękodzieło itp.) odgrywają znaczącą rolę w twoim życiu?" },
 { type: "yesno", text: "Czy chciałbyś, aby ta aplikacja okazjonalnie proponowała wskazówki dotyczące samoopieki na podstawie Twoich refleksji?" },
 { type: "text", text: "Co lubisz robić w wolnym czasie?" },
 { type: "text", text: "Czy jest coś jeszcze o tym, jak się ostatnio czułeś, co chciałbyś podzielić się?" },
 ],
 progressSummary: "{count} z {target} wpisów napisanych w tym {period}.", periodDay: "dniu", periodWeek: "tygodniu",
 guestCounterTitle: "Darmowe Wpisy", guestCounterSummary: "Wykorzystano {count} z {limit} darmowych wpisów. Zarejestruj się, aby kontynuować zapisywanie.",
 resetConfirmTitle: "Nowy Początek",
 resetConfirmMessage: "Ten dziennik ma nowy wygląd. Chcesz usunąć wpisy napisane przed tą aktualizacją, czy je zachować?",
 resetConfirmKeepBtn: "Zachowaj Moje Wpisy", resetConfirmClearBtn: "Usuń Wpisy",
 timeFrameHintPreferred: "Teraz jest {now}. Twój preferowany czas (czasy) pisania: {prefs}.",
 timeFrameHintGood: "Teraz jest {now} — dobry czas na pisanie, zgodnie z Twoimi preferencjami.",
 emotion_Joy: "Radość", emotion_Gratitude: "Wdzięczność", emotion_Calm: "Spokój", emotion_Sadness: "Smutek",
 emotion_Anxiety: "Niepokój", emotion_Anger: "Gniew", emotion_Stress: "Stres", emotion_Neutral: "Neutralny",
 strategies_Joy: [
 "Zapisz, co konkretnie sprawiło, że ten moment był dobry, abyś mógł go odtworzyć.",
 "Podziel się tym uczuciem z kimś bliskim.",
 "Pozwól sobie cieszyć się tym przez chwilę, przed przejściem do następnego zadania.",
 ],
 strategies_Gratitude: [
 "Dodaj jedną rzecz do listy wdzięczności, którą prowadzisz wraz z tym dziennikiem.",
 "Powiedz danej osobie, że ją doceniasz.",
 "Zauważ, jak to uczucie odczuwasz w ciele — nazwij je, aby je rozpoznać ponownie.",
 ],
 strategies_Calm: [
 "Zapisz, jakie warunki doprowadziły do tego spokoju — chroń tę rutynę.",
 "Wykorzystaj ten stabilny moment, aby zaplanować coś, co odkładałeś.",
 "Kilka minut spokojnego oddychania może wydłużyć ten stan.",
 ],
 strategies_Sadness: [
 "Pozwól temu uczuciu istnieć bez oceniania go — smutek jest informacją, nie wadą.",
 "Skontaktuj się z osobą, której ufasz, nawet krótką wiadomością.",
 "Zrób dla siebie coś małego i miłego dzisiaj (spacer, herbata, odpoczynek).",
 "Jeśli to trwa prawie codziennie przez dwa tygodnie lub dłużej, rozważ rozmowę ze specjalistą.",
 ],
 strategies_Anxiety: [
 "Wypróbuj technikę 5-4-3-2-1: 5 rzeczy, które widzisz, 4 które słyszysz, 3 które czujesz, 2 które wąchasz, 1 którą smakujesz.",
 "Zapisz konkretne zmartwienie, a potem jedno małe działanie, które możesz podjąć.",
 "Oddychanie kwadratowe: wdech 4s, wstrzymaj 4s, wydech 4s, wstrzymaj 4s, powtarzaj 2 minuty.",
 "Ogranicz nocne przewijanie/wiadomości, jeśli podsycają zmartwienie.",
 ],
 strategies_Anger: [
 "Zatrzymaj się przed odpowiedzią na to, co to wywołało — najpierw 10 powolnych wdechów.",
 "Napisz nieprzefiltrowaną wersję prywatnie, a potem spokojniejszą wersję, którą faktycznie byś powiedział.",
 "Fizyczne rozładowanie pomaga: szybki spacer lub rozciąganie przed podjęciem decyzji.",
 ],
 strategies_Stress: [
 "Wybierz najbardziej naglące zadanie i zignoruj resztę na następną godzinę.",
 "Zrób 5-minutową przerwę od ekranów.",
 "Zapisz wszystko, co masz na myśli, a potem podziel na 'dzisiaj', 'później' i 'nie moja sprawa'.",
 "Sprawdź swój sen z ostatnich dwóch nocy — zmęczenie wzmacnia stres.",
 ],
 strategies_Neutral: [
 "Nie wykryto silnej emocji — to całkowicie w porządku. Spróbuj dodać więcej szczegółów następnym razem.",
 "Zastanów się nad konkretnym momentem z dzisiejszego dnia, dobrym lub złym, i jak się z nim czułeś.",
 ],
 },

 ar: {
 appTitle: "قناة أنت", langBtnLabel: "اللغة", themeBtnLabel: "المظهر",
 themeLight: "فاتح", themeDark: "داكن", themeInvert: "سلبي ضوئي", themeMulticolor: "متعدد الألوان",
 signUpBtn: "إنشاء حساب", logInBtn: "تسجيل الدخول", logOutBtn: "تسجيل الخروج",
 tabDashboard: "لوحة التحكم", tabWrite: "كتابة", tabHistory: "السجل والتأمل", tabSettings: "الإعدادات",
 dashboardWelcome: "مرحباً بعودتك", dashboardSubtitle: "نظرة سريعة على يومياتك، ومساحة كونية صغيرة للكتابة.",
 statTotalEntries: "إجمالي التدوينات", statStreak: "أيام متتالية", statTopEmotion: "المشاعر الأكثر شيوعاً",
 quickEntryTitle: "تدوينة سريعة", tabCommunity: "المجتمع", communityTitle: "المجتمع",
 communityDesc: "مساحة دردشة تجريبية محلية — هؤلاء رفقاء افتراضيون على هذا الجهاز، وليسوا أشخاصاً حقيقيين على أجهزة أخرى.",
 messagePlaceholder: "اكتب رسالة...", sendBtn: "إرسال", noMessagesYet: "لا توجد رسائل بعد — قل مرحباً!",
 captionToggleLabel: "إظهار الترجمة الفورية أثناء التحدث (لمستخدمي الصم وضعاف السمع)",
 progressTitle: "تقدّم اليوم", newEntryTitle: "تدوينة جديدة",
 entryPlaceholder: "كيف تشعر؟ ماذا حدث اليوم؟", saveEntryBtn: "حفظ التدوينة",
 entryAiDesc: "اكتب عن يومك في الأقسام المناسبة. سيقرأ مساعد الذكاء الاصطناعي كلماتك ويعكسها لك.",
 entryMorningLabel: "الصباح", entryMorningPlaceholder: "كيف كان صباحك؟",
 entryAfternoonLabel: "بعد الظهر", entryAfternoonPlaceholder: "كيف كان بعد ظهرك؟",
 entryNightLabel: "الليل", entryNightPlaceholder: "كيف انتهت ليلتك؟",
 generateReflectionBtn: "إنشاء تأمل", aiLoadingMsg: "نتأمل في يومك…",
 missingApiKeyMsg: "أضف مفتاح API لـ Gemini في الإعدادات لإنشاء تأملات بالذكاء الاصطناعي.",
 aiRequestFailedMsg: "حدث خطأ أثناء الاتصال بمساعد الذكاء الاصطناعي. حاول مرة أخرى.",
 noSummaryMsg: "لا يوجد شيء لتلخيصه حتى الآن.",
 aiResourcesTitle: "موارد قد تساعد", aiResourcesDisclaimer: "مقترح من الذكاء الاصطناعي، ولا يحل محل الدعم المتخصص.",
 favoriteResourceLabel: "إضافة هذا المصدر إلى المفضلة", noFavoritesMsg: "لم تقم بإضافة أي مصادر إلى المفضلة بعد.",
 reflectionTitle: "تأمل في هذه التدوينة", predominantLabel: "المشاعر السائدة المكتشفة:",
 filterTitle: "تصفية", timeOfDayLabel: "وقت اليوم:",
 timeAll: "الكل", timeMorning: "الصباح", timeAfternoon: "بعد الظهر", timeEvening: "المساء", timeNight: "الليل", timeDay: "اليوم كاملاً",
 emotionTrendTitle: "اتجاه المشاعر", allEntriesTitle: "جميع التدوينات",
 emotionLibraryTitle: "مكتبة المشاعر", emotionLibraryDesc: "تصفح تدويناتك السابقة مجمّعة حسب المشاعر المكتشفة فيها.",
 noEntriesYet: "لا توجد تدوينات بعد.", nothingToChart: "لا يوجد شيء لعرضه بعد.",
 tabMotivation: "التحفيز", motivationQuoteTitle: "تحفيز يومي", newQuoteBtn: "اقتباس جديد",
 motivationTipsTitle: "نصائح مفيدة", motivationResourcesTitle: "استمر في النمو",
 motivationResourcesDesc: "بعض الأفكار اللطيفة لبناء الزخم، عندما تحتاج إلى دفعة.",
 motivationLibraryTitle: "مكتبتي", motivationLibraryDesc: "المصادر التي أضفتها إلى المفضلة من تأملاتك بالذكاء الاصطناعي.",
 motivationTips: [
 "ابدأ بمهمة صغيرة واحدة — الزخم ينمو من العمل، لا العكس.",
 "احتفل بالانتصارات الصغيرة، لا الكبيرة فقط.",
 "حرّك جسمك لبضع دقائق — يغيّر ذلك مزاجك أكثر مما تتوقع.",
 "تواصل مع شخص واحد تثق به اليوم.",
 "اكتب ثلاثة أشياء أنت ممتن لها.",
 "قسّم الأهداف الكبيرة إلى أصغر خطوة تالية ممكنة.",
 "الراحة منتجة أيضاً — لا تتخطّاها.",
 ],
 motivationResources: [
 "أعد زيارة تدوينة قديمة ولاحظ المسافة التي قطعتها.",
 "حدد هدفاً صغيراً ومحدداً لهذا الأسبوع.",
 "جرّب هواية جديدة لمدة 15 دقيقة فقط.",
 "اقرأ أو استمع إلى شيء يلهمك.",
 "خطط لمكافأة صغيرة عند إنهاء شيء صعب.",
 "تابع تسلسل لوحة التحكم — الاستمرارية أهم من الشدة.",
 ],
 tabInsight: "البصيرة", insightTitle: "بصيرة القرار",
 insightIntro: "أجب على سلسلة من السيناريوهات المفتوحة حول العمل والعائلة والمدرسة والأصدقاء والزواج — بالطريقة التي تستجيب بها حقاً. عند الانتهاء، ستحصل على ملخص تأملي للنغمة العاطفية في إجاباتك. هذا ليس اختبار شخصية سريرياً، بل مجرد مرآة للتأمل الذاتي.",
 startInsightBtn: "ابدأ", insightResponsePlaceholder: "كيف ستستجيب؟",
 nextBtn: "التالي", finishBtn: "إنهاء", retakeInsightBtn: "إعادة المحاولة",
 insightSummaryTitle: "ملخصك", insightNoResponses: "لم تُسجَّل أي إجابات.",
 insightScenariosAnswered: "السيناريوهات المُجابة", insightTopTone: "النغمة العاطفية الأكثر شيوعاً",
 insightAvgLength: "متوسط طول الإجابة (حروف)", insightByCategory: "حسب الفئة",
 prefTimeFrameTitle: "الوقت (الأوقات) المفضل",
 prefTimeFrameDesc: "اختر متى تودّ أن يتم تذكيرك بالكتابة خلال اليوم.",
 writingFreqTitle: "تكرار الكتابة", writingFreqDesc: "كم عدد التدوينات التي تودّ كتابتها؟",
 perDay: "في اليوم", perWeek: "في الأسبوع", saveSettingsBtn: "حفظ الإعدادات", settingsSavedMsg: "تم حفظ الإعدادات.",
 signupTitle: "أنشئ حسابك", loginTitle: "تسجيل الدخول",
 lblUsername: "اسم المستخدم", lblPassword: "كلمة المرور", lblConfirmPassword: "تأكيد كلمة المرور", lblAge: "العمر",
 lblGender: "الجنس", lblLocation: "الموقع", optionalTag: "(اختياري)", locationPlaceholder: "المدينة، الدولة",
 genderPreferNot: "أفضل عدم الإفادة", genderFemale: "أنثى", genderMale: "ذكر", genderNonBinary: "غير ثنائي",
 interestsLegend: "الاهتمامات الطبيعية",
 interestReading: "القراءة", interestSports: "الرياضة", interestMusic: "الموسيقى", interestArt: "الفن",
 interestTravel: "السفر", interestCooking: "الطبخ", interestGaming: "الألعاب", interestNature: "الطبيعة",
 interestTechnology: "التكنولوجيا", interestFitness: "اللياقة", interestWriting: "الكتابة", interestMovies: "أفلام/تلفزيون",
 cancelBtn: "إلغاء", createAccountBtn: "إنشاء حساب", continueBtn: "متابعة",
 youthPreview: "سيتم تسجيلك بملف تعريف الشباب.", adultPreview: "سيتم تسجيلك بملف تعريف البالغين.",
 errUsernameAgeRequired: "اسم المستخدم والعمر مطلوبان.", errUsernameTaken: "اسم المستخدم هذا مستخدم بالفعل.",
 errPasswordTooShort: "يجب أن تكون كلمة المرور 4 أحرف على الأقل.", errPasswordsMismatch: "كلمتا المرور غير متطابقتين.",
 errLoginIncorrect: "اسم المستخدم أو كلمة المرور غير صحيحة.",
 welcomeText: "مرحباً، {username} ({status})", youthLabel: "شاب", adultLabel: "بالغ",
 tfaTitle: "تأكد أنه أنت", tfaInstructions: "اضغط على الأرقام بالترتيب من الأصغر إلى الأكبر.",
 tfaWordInstructions: "اختر الكلمة التي تطابق الصورة.",
 tfaErrorMsg: "ليس تماماً — هذا رمز جديد. حاول مرة أخرى.", tfaVerifiedBtn: "تم التحقق — متابعة",
 tfaCodeInstructions: "اكتب الرمز الظاهر أدناه تماماً كما يظهر.", tfaCodePlaceholder: "اكتب الرمز هنا", tfaVerifyBtn: "تحقق",
 aiSettingsTitle: "تأملات الذكاء الاصطناعي",
 aiSettingsDesc: "أضف مفتاح API الخاص بك من Google Gemini لتفعيل الملخصات اليومية واقتراحات الموارد المُنشأة بالذكاء الاصطناعي. يُخزَّن مفتاحك في هذا المتصفح فقط، ولا يُرسل إلى أي مكان آخر سوى واجهة برمجة تطبيقات Google.",
 lblGeminiKey: "مفتاح Gemini API", geminiKeyPlaceholder: "ألصق مفتاح API الخاص بك", saveKeyBtn: "حفظ المفتاح", keySavedMsg: "تم حفظ مفتاح API.",
 calendarCardTitle: "تقويم اليوميات", calendarCardDesc: "اختر أياماً محددة خلال العام تريد تخصيصها للكتابة.",
 calendarBtn: "اختر أيام الكتابة", calendarDialogTitle: "خطط لأيام كتابتك",
 calendarDialogDesc: "اضغط على أي يوم لتحديده كيوم تريد تخصيصه للكتابة. اضغط مرة أخرى لإلغاء التحديد.",
 closeBtn: "إغلاق", plannedSummary: "تم تخطيط {count} يوم هذا الشهر",
 monthlyPlanTitle: "خطتك الشهرية للكتابة",
 monthlyPlanIntro: "تهانينا على أول تدوينة لك! تبدأ خطتك الشهرية اليوم، {date}. هل تريد تخطيط أيام أخرى هذا الشهر؟",
 monthlyPlanCta: "اختر أيامي", gotItBtn: "حسناً",
 searchDialogTitle: "البحث في تدويناتك", searchPlaceholder: "البحث بكلمة مفتاحية...",
 searchNoResults: "لا توجد تدوينات تطابق بحثك.",
 guestLimitTitle: "احفظ تقدمك",
 guestLimitMessage: "لقد وصلت إلى حد 10 تدوينات للزوار. أنشئ حساباً أو سجّل الدخول لمواصلة حفظ تأملاتك.",
 notNowBtn: "ليس الآن",
 profileTitle: "ملفي الشخصي", profileUsernameLabel: "اسم المستخدم", profileSurveyTitle: "نتائج الاستبيان",
 profileNoSurvey: "لا يوجد استبيان مسجل لهذا الحساب.",
 profilePasswordTitle: "كلمة المرور", changePasswordBtn: "تغيير كلمة المرور",
 currentPasswordLabel: "كلمة المرور الحالية", newPasswordLabel: "كلمة المرور الجديدة",
 confirmNewPasswordLabel: "تأكيد كلمة المرور الجديدة", savePasswordBtn: "حفظ كلمة المرور",
 passwordChangedMsg: "تم تحديث كلمة المرور.",
 errCurrentPasswordIncorrect: "كلمة المرور الحالية غير صحيحة.",
 errNewPasswordMismatch: "كلمتا المرور الجديدتان غير متطابقتين.",
 errNewPasswordTooShort: "يجب أن تكون كلمة المرور الجديدة 4 أحرف على الأقل.",
 surveyAnswerYes: "نعم", surveyAnswerNo: "لا",
 profilePictureLabel: "الصورة الشخصية", uploadPhotoBtn: "تحميل صورة",
 errAvatarTooLarge: "يرجى اختيار صورة أصغر من 2 ميجابايت.",
 homeTaglineDark: "تتبّع مشاعرك. تأمل في أيامك. استكشف كونك بالسرعة التي تناسبك.",
 homeTaglineLight: "هل تكتب معنا بالفعل؟ مرحباً بعودتك.",
 continueAsGuest: "الاستمرار كزائر",
 lightModeBtn: "فاتح", darkModeBtn: "داكن",
 musicOnBtn: "إيقاف الموسيقى", musicOffBtn: "تشغيل الموسيقى",
 readAloudBtn: "قراءة بصوت عالٍ", stopReadingBtn: "إيقاف القراءة",
 surveyTitle: "بعض الأسئلة السريعة",
 surveyDisclaimer: "هذا ليس تقييماً سريرياً، وتبقى إجاباتك خاصة على هذا الجهاز. تساعد فقط في تخصيص التطبيق لك. إذا كنت تواجه أزمة، يرجى التواصل مع متخصص في الصحة النفسية أو خدمات الطوارئ المحلية.",
 surveyHint: "يرجى الإجابة على كل سؤال قبل المتابعة.",
 surveyCompleteBtn: "إكمال",
 surveyYes: "نعم", surveyNo: "لا",
 surveyQuestions: [
 { type: "yesno", text: "هل تشعر بشكل عام بالرضا عن رفاهيتك العامة الآن؟" },
 { type: "yesno", text: "هل سبق لك أن طلبت دعماً من متخصص في الصحة النفسية (معالج، مستشار، إلخ)؟" },
 { type: "yesno", text: "هل تشعر أن لديك أشخاصاً يمكنك اللجوء إليهم عندما تواجه صعوبة؟" },
 { type: "yesno", text: "هل تشعر غالباً بأنك مُثقَل بمشاعرك؟" },
 { type: "yesno", text: "هل خضت تجربة من قبل تصفها بأنها صادمة؟" },
 { type: "yesno", text: "هل تشعر أن لديك طرقاً صحية للتعامل مع التوتر؟" },
 { type: "yesno", text: "هل تعاني أحياناً من أعراض مثل صعوبة النوم أو تسارع الأفكار أو ذكريات مرتبطة بحدث سابق؟" },
 { type: "yesno", text: "هل تخصص وقتاً بانتظام لهواية أو نشاط تستمتع به حقاً؟" },
 { type: "yesno", text: "هل تقول إن الأنشطة الإبداعية (الفن، الموسيقى، الكتابة، الحرف اليدوية، إلخ) تلعب دوراً مهماً في حياتك؟" },
 { type: "yesno", text: "هل تود أن يقترح هذا التطبيق أحياناً نصائح للعناية الذاتية بناءً على تأملاتك؟" },
 { type: "text", text: "ما هو الشيء الذي تستمتع بفعله في وقت فراغك؟" },
 { type: "text", text: "هل هناك أي شيء آخر عن شعورك في الفترة الأخيرة تريد مشاركته؟" },
 ],
 progressSummary: "تمت كتابة {count} من {target} تدوينات هذا {period}.", periodDay: "اليوم", periodWeek: "الأسبوع",
 guestCounterTitle: "تدوينات مجانية", guestCounterSummary: "تم استخدام {count} من {limit} تدوينات مجانية. سجّل للاستمرار في الحفظ.",
 resetConfirmTitle: "بداية جديدة",
 resetConfirmMessage: "حصلت هذه اليوميات على مظهر جديد. هل تريد حذف التدوينات المكتوبة قبل هذا التحديث، أم الاحتفاظ بها؟",
 resetConfirmKeepBtn: "الاحتفاظ بتدويناتي", resetConfirmClearBtn: "حذف التدوينات",
 timeFrameHintPreferred: "الوقت الآن {now}. وقتك (أوقاتك) المفضل للكتابة: {prefs}.",
 timeFrameHintGood: "الوقت الآن {now} — وقت جيد للكتابة بحسب تفضيلاتك.",
 emotion_Joy: "فرح", emotion_Gratitude: "امتنان", emotion_Calm: "هدوء", emotion_Sadness: "حزن",
 emotion_Anxiety: "قلق", emotion_Anger: "غضب", emotion_Stress: "توتر", emotion_Neutral: "محايد",
 strategies_Joy: [
 "اكتب ما الذي جعل هذه اللحظة جيدة بالتحديد، حتى تتمكن من إعادتها.",
 "شارك هذا الشعور مع شخص مقرب منك.",
 "تمتع به للحظة قبل الانتقال إلى المهمة التالية.",
 ],
 strategies_Gratitude: [
 "أضف بنداً إلى قائمة الامتنان التي تحتفظ بها مع هذه المذكرات.",
 "أخبر الشخص المعني بأنك تقدّره.",
 "لاحظ كيف يؤثر هذا الشعور في جسدك — سمِّه لتتعرف عليه مجدداً.",
 ],
 strategies_Calm: [
 "لاحظ ما الذي أدى إلى هذا الهدوء — احمِ هذه العادة.",
 "استخدم هذه اللحظة المستقرة لتخطط لشيء كنت تؤجله.",
 "بضع دقائق من التنفس البطيء يمكن أن تمد هذه الحالة.",
 ],
 strategies_Sadness: [
 "اسمح للمشاعر بالوجود دون إصدار حكم عليها — الحزن معلومة، لا عيب.",
 "تواصل مع شخص تثق به، حتى برسالة قصيرة.",
 "افعل شيئاً صغيراً ولطيفاً لنفسك اليوم (نزهة، شاي، راحة).",
 "إذا استمر هذا الشعور معظم الأيام لمدة أسبوعين أو أكثر، فكر بالتحدث مع متخصص.",
 ],
 strategies_Anxiety: [
 "جرّب تمرين 5-4-3-2-1: 5 أشياء تراها، 4 تسمعها، 3 تلمسها، 2 تشمها، 1 تتذوقه.",
 "اكتب القلق المحدد، ثم خطوة صغيرة واحدة يمكنك اتخاذها.",
 "تنفس الصندوق: شهيق 4 ثوانٍ، حبس 4 ثوانٍ، زفير 4 ثوانٍ، حبس 4 ثوانٍ، كرر لمدة دقيقتين.",
 "قلل من التصفح الليلي/الأخبار إذا كانت تغذي القلق.",
 ],
 strategies_Anger: [
 "توقف قبل الرد على ما تسبب في ذلك — 10 أنفاس بطيئة أولاً.",
 "اكتب النسخة غير المنقّاة بشكل خاص، ثم نسخة أكثر هدوءاً ستقولها بالفعل.",
 "التنفيس الجسدي يساعد: مشي سريع أو تمارين تمديد قبل أن تقرر ماذا تفعل.",
 ],
 strategies_Stress: [
 "اختر المهمة الأكثر إلحاحاً وتجاهل الباقي للساعة القادمة.",
 "خذ استراحة 5 دقائق بعيداً عن الشاشات.",
 "اكتب كل ما يدور في ذهنك، ثم رتبه إلى 'اليوم' و'لاحقاً' و'ليس عليّ حمله'.",
 "تحقق من نومك في الليلتين الأخيرتين — التعب يضخّم التوتر.",
 ],
 strategies_Neutral: [
 "لم يتم اكتشاف مشاعر قوية — هذا أمر طبيعي تماماً. حاول إضافة مزيد من التفاصيل في المرة القادمة.",
 "تأمل في لحظة محددة من اليوم، جيدة أو سيئة، وكيف جعلتك تشعر.",
 ],
 },

 zh: {
 appTitle: "连通本我", langBtnLabel: "语言", themeBtnLabel: "主题",
 themeLight: "浅色", themeDark: "深色", themeInvert: "负片", themeMulticolor: "多彩",
 signUpBtn: "注册", logInBtn: "登录", logOutBtn: "登出",
 tabDashboard: "仪表盘", tabWrite: "写日记", tabHistory: "历史与反思", tabSettings: "设置",
 dashboardWelcome: "欢迎回来", dashboardSubtitle: "快速浏览你的日记，还有一个宇宙感的小写作空间。",
 statTotalEntries: "总条目数", statStreak: "连续天数", statTopEmotion: "最常见情绪",
 quickEntryTitle: "快速记录", tabCommunity: "社区", communityTitle: "社区",
 communityDesc: "一个本地演示聊天空间——这些是此设备上的示例同伴，不是其他安装版本上的真实用户。",
 messagePlaceholder: "输入消息...", sendBtn: "发送", noMessagesYet: "还没有消息——打个招呼吧！",
 captionToggleLabel: "说话时显示实时字幕（适用于听障/重听用户）",
 progressTitle: "今日进度", newEntryTitle: "新条目",
 entryPlaceholder: "你感觉如何？今天发生了什么？", saveEntryBtn: "保存条目",
 entryAiDesc: "在适用的部分写下你的一天。AI助手会阅读你的文字并为你反映出来。",
 entryMorningLabel: "早上", entryMorningPlaceholder: "你的早上过得怎样？",
 entryAfternoonLabel: "下午", entryAfternoonPlaceholder: "你的下午过得怎样？",
 entryNightLabel: "深夜", entryNightPlaceholder: "夜晚是如何结束的？",
 generateReflectionBtn: "生成反思", aiLoadingMsg: "正在反思你的一天…",
 missingApiKeyMsg: "请在设置中添加Gemini API密钥以生成AI反思。",
 aiRequestFailedMsg: "连接AI助手时出现问题。请重试。",
 noSummaryMsg: "目前没有可总结的内容。",
 aiResourcesTitle: "可能有帮助的资源", aiResourcesDisclaimer: "由AI建议，不能替代专业支持。",
 favoriteResourceLabel: "收藏此资源", noFavoritesMsg: "你还没有收藏任何资源。",
 reflectionTitle: "这篇条目的反思", predominantLabel: "检测到的主要情绪：",
 filterTitle: "筛选", timeOfDayLabel: "时间段：",
 timeAll: "全部", timeMorning: "早上", timeAfternoon: "下午", timeEvening: "晚上", timeNight: "深夜", timeDay: "全天",
 emotionTrendTitle: "情绪趋势", allEntriesTitle: "所有条目",
 emotionLibraryTitle: "情绪库", emotionLibraryDesc: "按检测到的情绪浏览你过去的条目。",
 noEntriesYet: "还没有条目。", nothingToChart: "暂无可显示内容。",
 tabMotivation: "激励", motivationQuoteTitle: "每日激励", newQuoteBtn: "新的语录",
 motivationTipsTitle: "实用小贴士", motivationResourcesTitle: "持续成长",
 motivationResourcesDesc: "当你需要一点推动力时，这里有一些温和的想法来积累动力。",
 motivationLibraryTitle: "我的资料库", motivationLibraryDesc: "你从AI反思中收藏的资源。",
 motivationTips: [
 "从一件小事做起——动力来自行动，而不是相反。",
 "庆祝小小的胜利，而不只是大的。",
 "动一动身体几分钟——这比你想的更能改变心情。",
 "今天联系一个你信任的人。",
 "写下三件你感激的事。",
 "把大目标拆分成最小的下一步。",
 "休息也是有意义的——别跳过它。",
 ],
 motivationResources: [
 "回顾一篇旧条目，留意自己走了多远。",
 "为本周设定一个小而具体的目标。",
 "尝试一个新爱好，哪怕只有15分钟。",
 "阅读或聆听能激励你的东西。",
 "为完成一件难事计划一个小奖励。",
 "查看你的仪表盘连续记录——坚持胜过强度。",
 ],
 tabInsight: "洞察", insightTitle: "决策洞察",
 insightIntro: "回答一系列关于工作、家庭、学校、朋友和婚姻的开放式情境——按照你真实会做的反应来回答。完成后，你会得到对你回答中情绪基调的反思性总结。这不是临床人格测试，只是一面自我反思的镜子。",
 startInsightBtn: "开始", insightResponsePlaceholder: "你会如何应对？",
 nextBtn: "下一个", finishBtn: "完成", retakeInsightBtn: "重新测试",
 insightSummaryTitle: "你的总结", insightNoResponses: "没有记录任何回答。",
 insightScenariosAnswered: "已回答情境数", insightTopTone: "最常见情绪基调",
 insightAvgLength: "平均回答长度（字符）", insightByCategory: "按类别",
 prefTimeFrameTitle: "偏好的时间段",
 prefTimeFrameDesc: "选择一天中你希望被提醒写日记的时间。",
 writingFreqTitle: "写作频率", writingFreqDesc: "你希望写多少篇条目？",
 perDay: "每天", perWeek: "每周", saveSettingsBtn: "保存设置", settingsSavedMsg: "设置已保存。",
 signupTitle: "创建账户", loginTitle: "登录",
 lblUsername: "用户名", lblPassword: "密码", lblConfirmPassword: "确认密码", lblAge: "年龄",
 lblGender: "性别", lblLocation: "所在地", optionalTag: "（可选）", locationPlaceholder: "城市，国家",
 genderPreferNot: "不愿透露", genderFemale: "女", genderMale: "男", genderNonBinary: "非二元性别",
 interestsLegend: "天生兴趣",
 interestReading: "阅读", interestSports: "运动", interestMusic: "音乐", interestArt: "艺术",
 interestTravel: "旅行", interestCooking: "烹饪", interestGaming: "游戏", interestNature: "自然",
 interestTechnology: "科技", interestFitness: "健身", interestWriting: "写作", interestMovies: "电影/电视",
 cancelBtn: "取消", createAccountBtn: "创建账户", continueBtn: "继续",
 youthPreview: "您将以青少年资料注册。", adultPreview: "您将以成人资料注册。",
 errUsernameAgeRequired: "需要用户名和年龄。", errUsernameTaken: "该用户名已被使用。",
 errPasswordTooShort: "密码必须至少4个字符。", errPasswordsMismatch: "两次密码不一致。",
 errLoginIncorrect: "用户名或密码不正确。",
 welcomeText: "你好，{username}（{status}）", youthLabel: "青少年", adultLabel: "成人",
 tfaTitle: "验证是你本人", tfaInstructions: "按从小到大的顺序点击数字。",
 tfaWordInstructions: "选择与图片匹配的单词。",
 tfaErrorMsg: "不太对——这是新的验证码，请再试一次。", tfaVerifiedBtn: "已验证 — 继续",
 tfaCodeInstructions: "请准确输入下方显示的验证码。", tfaCodePlaceholder: "在此输入验证码", tfaVerifyBtn: "验证",
 aiSettingsTitle: "AI反思",
 aiSettingsDesc: "添加你自己的Google Gemini API密钥，以启用AI生成的每日总结和资源建议。你的密钥仅存储在此浏览器中，除发送给Google API外不会发送到任何其他地方。",
 lblGeminiKey: "Gemini API密钥", geminiKeyPlaceholder: "粘贴你的API密钥", saveKeyBtn: "保存密钥", keySavedMsg: "API密钥已保存。",
 calendarCardTitle: "日记日历", calendarCardDesc: "选择一年中你想专门用于写日记的具体日子。",
 calendarBtn: "选择日记日期", calendarDialogTitle: "规划你的写作日",
 calendarDialogDesc: "点击任意日期将其标记为想要写日记的日子，再次点击可取消标记。",
 closeBtn: "关闭", plannedSummary: "本月已计划 {count} 天",
 monthlyPlanTitle: "你的月度写作计划",
 monthlyPlanIntro: "恭喜你写下第一篇日记！你的月度计划从今天（{date}）开始。要为这个月安排更多日子吗？",
 monthlyPlanCta: "选择我的日期", gotItBtn: "知道了",
 searchDialogTitle: "搜索你的日记", searchPlaceholder: "按关键词搜索...",
 searchNoResults: "没有符合搜索条件的条目。",
 guestLimitTitle: "保存你的进度",
 guestLimitMessage: "你已达到访客的10篇条目上限。创建账户或登录以继续保存你的反思。",
 notNowBtn: "暂不",
 profileTitle: "我的资料", profileUsernameLabel: "用户名", profileSurveyTitle: "调查结果",
 profileNoSurvey: "此账户没有存档的调查。",
 profilePasswordTitle: "密码", changePasswordBtn: "更改密码",
 currentPasswordLabel: "当前密码", newPasswordLabel: "新密码",
 confirmNewPasswordLabel: "确认新密码", savePasswordBtn: "保存密码",
 passwordChangedMsg: "密码已更新。",
 errCurrentPasswordIncorrect: "当前密码不正确。",
 errNewPasswordMismatch: "新密码不一致。",
 errNewPasswordTooShort: "新密码必须至少4个字符。",
 surveyAnswerYes: "是", surveyAnswerNo: "否",
 profilePictureLabel: "头像", uploadPhotoBtn: "上传照片",
 errAvatarTooLarge: "请选择小于2MB的图片。",
 homeTaglineDark: "记录你的情绪，反思你的日子，按自己的节奏探索宇宙。",
 homeTaglineLight: "已经和我们一起写日记了吗？欢迎回来。",
 continueAsGuest: "以访客身份继续",
 lightModeBtn: "浅色", darkModeBtn: "深色",
 musicOnBtn: "停止音乐", musicOffBtn: "播放音乐",
 readAloudBtn: "朗读", stopReadingBtn: "停止朗读",
 surveyTitle: "几个简单的问题",
 surveyDisclaimer: "这不是临床评估，你的答案只保留在此设备上。它们只是帮助为你定制此应用。如果你正处于危机中，请联系心理健康专业人士或当地紧急服务。",
 surveyHint: "请回答每个问题后再继续。",
 surveyCompleteBtn: "完成",
 surveyYes: "是", surveyNo: "否",
 surveyQuestions: [
 { type: "yesno", text: "你目前总体上对自己的幸福感感到满意吗？" },
 { type: "yesno", text: "你是否曾寻求过心理健康专业人士（治疗师、咨询师等）的支持？" },
 { type: "yesno", text: "你觉得在遇到困难时有可以求助的人吗？" },
 { type: "yesno", text: "你是否经常感到被自己的情绪淹没？" },
 { type: "yesno", text: "你是否经历过你会形容为创伤性的事件？" },
 { type: "yesno", text: "你觉得自己有健康的方式来应对压力吗？" },
 { type: "yesno", text: "你是否有时会出现与过去事件相关的睡眠困难、思绪奔逸或闪回等症状？" },
 { type: "yesno", text: "你是否经常花时间在一项你真正喜欢的爱好或活动上？" },
 { type: "yesno", text: "你认为创造性活动（艺术、音乐、写作、手工艺等）在你的生活中扮演着重要角色吗？" },
 { type: "yesno", text: "你希望这个应用偶尔根据你的反思提出一些自我关怀的建议吗？" },
 { type: "text", text: "你在空闲时间喜欢做什么？" },
 { type: "text", text: "关于你最近的感受，还有什么想分享的吗？" },
 ],
 progressSummary: "本{period}已写 {count}/{target} 篇。", periodDay: "天", periodWeek: "周",
 guestCounterTitle: "免费条目", guestCounterSummary: "已使用 {count}/{limit} 个免费条目。注册以继续保存。",
 resetConfirmTitle: "全新开始",
 resetConfirmMessage: "这个日记本有了新外观。你想清除此次更新前写的条目，还是保留它们？",
 resetConfirmKeepBtn: "保留我的条目", resetConfirmClearBtn: "清除条目",
 timeFrameHintPreferred: "现在是{now}。你偏好的写作时间：{prefs}。",
 timeFrameHintGood: "现在是{now}——根据你的偏好，这是写日记的好时机。",
 emotion_Joy: "喜悦", emotion_Gratitude: "感恩", emotion_Calm: "平静", emotion_Sadness: "悲伤",
 emotion_Anxiety: "焦虑", emotion_Anger: "愤怒", emotion_Stress: "压力", emotion_Neutral: "中性",
 strategies_Joy: [
 "写下具体是什么让这一刻变得美好，以便重现它。",
 "把这种感觉分享给你亲近的人。",
 "花一分钟好好体会，再继续下一件事。",
 ],
 strategies_Gratitude: [
 "在你的感恩清单上添加一项，与这本日记放在一起。",
 "告诉相关的人你很感激他们。",
 "留意这种感觉在身体上的反应——为它命名以便再次识别。",
 ],
 strategies_Calm: [
 "记下是什么条件带来了这种平静——保护好这种习惯。",
 "利用这个稳定的时刻去计划你一直拖延的事情。",
 "几分钟的缓慢呼吸可以延长这种状态。",
 ],
 strategies_Sadness: [
 "允许这种感觉存在而不加评判——悲伤是信息，不是缺陷。",
 "联系一个你信任的人，哪怕只是发一条简短的消息。",
 "今天为自己做一件小小的、温柔的事（散步、喝茶、休息）。",
 "如果这种感觉几乎每天持续两周以上，考虑寻求专业帮助。",
 ],
 strategies_Anxiety: [
 "尝试5-4-3-2-1感官练习：看5件东西，听4种声音，触摸3种物体，闻2种气味，尝1种味道。",
 "写下具体的担忧，然后想出一个可以采取的小行动。",
 "方块呼吸法：吸气4秒，保持4秒，呼气4秒，保持4秒，重复2分钟。",
 "如果深夜刷手机/看新闻加剧了担忧，请适当限制。",
 ],
 strategies_Anger: [
 "在回应之前先暂停——先做10次缓慢的呼吸。",
 "先私下写下未经过滤的版本，再写一个你真正会说出口的、更平和的版本。",
 "身体释放有帮助：在决定怎么做之前快走或做些拉伸。",
 ],
 strategies_Stress: [
 "选出最紧急的一件事，在接下来一小时内忽略其他事情。",
 "远离屏幕休息5分钟。",
 "把所有占据你心思的事情写下来，再分成『今天』『以后』和『不归我管』。",
 "回顾最近两晚的睡眠情况——疲劳会放大压力感。",
 ],
 strategies_Neutral: [
 "没有检测到强烈情绪——这完全没问题。下次可以多写一些细节，反思会更丰富。",
 "回想今天一个具体的时刻，无论好坏，以及它带来的感受。",
 ],
 },

};

const LANG_KEY = "journal_lang";
const LOCALE_MAP = {
 en: "en-US", es: "es-ES", ru: "ru-RU", fr: "fr-FR", ko: "ko-KR", ja: "ja-JP", pt: "pt-PT",
 ar: "ar-SA", de: "de-DE", it: "it-IT", pl: "pl-PL", zh: "zh-CN",
};

function currentLang() {
 return localStorage.getItem(LANG_KEY) || "en";
}

function t(key, vars) {
 const lang = currentLang();
 const dict = TRANSLATIONS[lang] || TRANSLATIONS.en;
 let str = dict[key] ?? TRANSLATIONS.en[key] ?? key;
 if (Array.isArray(str)) return str; // strategy lists
 if (vars) {
 for (const [k, v] of Object.entries(vars)) {
 str = str.replace(`{${k}}`, v);
 }
 }
 return str;
}

function localeTag() {
 return LOCALE_MAP[currentLang()] || "en-US";
}

function applyLanguage(lang) {
 localStorage.setItem(LANG_KEY, lang);
 document.documentElement.lang = lang;
 document.documentElement.dir = RTL_LANGS.includes(lang) ? "rtl" : "ltr";

 document.querySelectorAll("[data-i18n]").forEach((el) => {
 el.textContent = t(el.dataset.i18n);
 });
 document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
 el.placeholder = t(el.dataset.i18nPlaceholder);
 });

 // Re-render dynamic content that embeds translated strings.
 renderTimeFrameHint();
 renderProgress();
 renderAuthUI();
 if (document.getElementById("tab-history").classList.contains("active")) renderHistory();
 const preview = document.getElementById("ageStatusPreview");
 if (preview && preview.dataset.status) {
 preview.textContent = t(preview.dataset.status === "youth" ? "youthPreview" : "adultPreview");
 }
}

// ---- Language splash screen (shown before the home screen every load) ----
function buildLangSplash() {
 const grid = document.getElementById("langSplashGrid");
 grid.innerHTML = LANGUAGES.map(
 (l) => `<button type="button" class="lang-splash-flag" data-lang="${l.code}"><span class="flag">${l.flag}</span><span>${l.name}</span></button>`
 ).join("");
 grid.querySelectorAll(".lang-splash-flag").forEach((btn) => {
 btn.classList.toggle("selected", btn.dataset.lang === currentLang());
 btn.addEventListener("click", () => {
 applyLanguage(btn.dataset.lang);
 document.getElementById("langSplashScreen").classList.add("hidden");
 if (getSession()) showAppShell();
 else showHomeScreen();
 });
 });
}

// Lets the user reopen the language picker at any time from the Dashboard
// (or the home screen) instead of only seeing it once on first load.
document.getElementById("langSettingsFab").addEventListener("click", () => {
 document.getElementById("appShell").classList.add("hidden");
 document.getElementById("homeScreen").classList.add("hidden");
 buildLangSplash();
 document.getElementById("langSplashScreen").classList.remove("hidden");
});

// ====================================================================
// Theme (no longer user-switchable from the UI — stays on whichever
// theme was last applied, defaulting to "light").
// ====================================================================
const THEME_KEY = "journal_theme";

function applyTheme(theme) {
 if (theme === "light") {
 document.documentElement.removeAttribute("data-theme");
 } else {
 document.documentElement.setAttribute("data-theme", theme);
 }
 localStorage.setItem(THEME_KEY, theme);
 document.getElementById("homeLightModeBtn").classList.toggle("active", theme === "light");
 document.getElementById("homeDarkModeBtn").classList.toggle("active", theme === "dark");
}

document.getElementById("homeLightModeBtn").addEventListener("click", () => applyTheme("light"));
document.getElementById("homeDarkModeBtn").addEventListener("click", () => applyTheme("dark"));

// ====================================================================
// Accounts: sign up / log in / 2FA
//
// NOTE: this is a fully local, single-browser demo. Passwords are run
// through a small non-cryptographic hash purely to avoid storing them
// as plain text in localStorage — it is NOT secure enough for a real
// multi-user product or for reused passwords.
// ====================================================================
const USERS_KEY = "journal_users";
const SESSION_KEY = "journal_session";

function loadUsers() {
 return JSON.parse(localStorage.getItem(USERS_KEY) || "[]");
}
function saveUsers(users) {
 localStorage.setItem(USERS_KEY, JSON.stringify(users));
}

function hashPassword(password) {
 let hash = 0;
 for (let i = 0; i < password.length; i++) {
 hash = (hash << 5) - hash + password.charCodeAt(i);
 hash |= 0;
 }
 return `h${hash}`;
}

function getSession() {
 return localStorage.getItem(SESSION_KEY);
}
function setSession(username) {
 if (username) localStorage.setItem(SESSION_KEY, username);
 else localStorage.removeItem(SESSION_KEY);
}

function renderAuthUI() {
 const username = getSession();
 const authButtons = document.getElementById("authButtons");
 const userBadge = document.getElementById("userBadge");
 if (username) {
 const user = loadUsers().find((u) => u.username === username);
 authButtons.classList.add("hidden");
 userBadge.classList.remove("hidden");
 document.getElementById("welcomeText").textContent = user
 ? t("welcomeText", { username: user.username, status: t(user.ageStatus === "youth" ? "youthLabel" : "adultLabel") })
 : t("welcomeText", { username, status: "" });
 } else {
 authButtons.classList.remove("hidden");
 userBadge.classList.add("hidden");
 }
 refreshUserScopedViews();
}

// Re-renders everything that reads per-user data, called whenever the
// signed-in account changes (login, signup, logout) so the UI switches to
// that account's own entries/settings/calendar instead of someone else's.
function refreshUserScopedViews() {
 document.getElementById("resultCard").classList.add("hidden");
 document.getElementById("dashResultCard").classList.add("hidden");
 renderSettingsForm();
 renderTimeFrameHint();
 renderProgress();
 renderDashboardStats();
 refreshAvatarUI();
 if (document.getElementById("tab-history").classList.contains("active")) renderHistory();
 document.getElementById("insightQuizCard").classList.add("hidden");
 document.getElementById("insightSummaryCard").classList.add("hidden");
 document.getElementById("insightIntroCard").classList.remove("hidden");
 insightResponses = [];
}

// ---- Sign up ----
const signupDialog = document.getElementById("signupDialog");
document.getElementById("signUpBtn").addEventListener("click", () => {
 document.getElementById("signupForm").reset();
 document.getElementById("signupError").classList.add("hidden");
 signupDialog.showModal();
});
document.getElementById("signupCancel").addEventListener("click", () => signupDialog.close());

document.getElementById("suAge").addEventListener("input", (e) => {
 const age = parseInt(e.target.value, 10);
 const preview = document.getElementById("ageStatusPreview");
 if (!age) {
 preview.textContent = "";
 delete preview.dataset.status;
 return;
 }
 preview.dataset.status = age < 18 ? "youth" : "adult";
 preview.textContent = t(age < 18 ? "youthPreview" : "adultPreview");
});

document.getElementById("signupForm").addEventListener("submit", (e) => {
 e.preventDefault();
 const username = document.getElementById("suUsername").value.trim();
 const password = document.getElementById("suPassword").value;
 const confirmPassword = document.getElementById("suConfirmPassword").value;
 const age = parseInt(document.getElementById("suAge").value, 10);
 const gender = document.getElementById("suGender").value;
 const location = document.getElementById("suLocation").value.trim();
 const interests = Array.from(document.querySelectorAll(".suInterest:checked")).map((cb) => cb.value);

 const errorEl = document.getElementById("signupError");
 const showError = (msg) => {
 errorEl.textContent = msg;
 errorEl.classList.remove("hidden");
 };

 const users = loadUsers();
 if (!username || !age) return showError(t("errUsernameAgeRequired"));
 if (users.some((u) => u.username.toLowerCase() === username.toLowerCase()))
 return showError(t("errUsernameTaken"));
 if (password.length < 4) return showError(t("errPasswordTooShort"));
 if (password !== confirmPassword) return showError(t("errPasswordsMismatch"));

 const ageStatus = age < 18 ? "youth" : "adult";
 users.push({
 username,
 passwordHash: hashPassword(password),
 age,
 ageStatus,
 gender,
 location,
 interests,
 createdAt: new Date().toISOString(),
 });
 saveUsers(users);

 signupDialog.close();
 setSession(username);
 renderAuthUI();
 startSurvey();
});

// ---- Log in ----
const loginDialog = document.getElementById("loginDialog");
let pendingLoginUsername = null;

document.getElementById("logInBtn").addEventListener("click", () => {
 document.getElementById("loginForm").reset();
 document.getElementById("loginError").classList.add("hidden");
 loginDialog.showModal();
});
document.getElementById("loginCancel").addEventListener("click", () => loginDialog.close());

document.getElementById("loginForm").addEventListener("submit", (e) => {
 e.preventDefault();
 const username = document.getElementById("liUsername").value.trim();
 const password = document.getElementById("liPassword").value;
 const errorEl = document.getElementById("loginError");

 const user = loadUsers().find((u) => u.username.toLowerCase() === username.toLowerCase());
 if (!user || user.passwordHash !== hashPassword(password)) {
 errorEl.textContent = t("errLoginIncorrect");
 errorEl.classList.remove("hidden");
 return;
 }

 pendingLoginUsername = user.username;
 loginDialog.close();
 startTwoFactorChallenge();
});

// ---- Log out ----
document.getElementById("logOutBtn").addEventListener("click", () => {
 setSession(null);
 renderAuthUI();
 showHomeScreen();
});

// ---- 2FA: type out a randomly generated 10-character code ----
const twoFADialog = document.getElementById("twoFADialog");
const TFA_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I/L, to avoid ambiguity
let tfaCode = "";

function generateTfaCode() {
 let code = "";
 for (let i = 0; i < 10; i++) {
 code += TFA_CODE_CHARS[Math.floor(Math.random() * TFA_CODE_CHARS.length)];
 }
 return code;
}

function renderTfaCode() {
 tfaCode = generateTfaCode();
 document.getElementById("tfaCodeDisplay").textContent = tfaCode;
 document.getElementById("tfaCodeInput").value = "";
 document.getElementById("tfaError").classList.add("hidden");
 document.getElementById("tfaVerifyBtn").classList.remove("hidden");
 document.getElementById("tfaContinueBtn").classList.add("hidden");
}

function startTwoFactorChallenge() {
 renderTfaCode();
 twoFADialog.showModal();
 document.getElementById("tfaCodeInput").focus();
}

document.getElementById("tfaVerifyBtn").addEventListener("click", () => {
 const input = document.getElementById("tfaCodeInput");
 if (input.value.trim().toUpperCase() === tfaCode) {
 document.getElementById("tfaVerifyBtn").classList.add("hidden");
 document.getElementById("tfaContinueBtn").classList.remove("hidden");
 } else {
 input.classList.add("shake");
 document.getElementById("tfaError").classList.remove("hidden");
 setTimeout(() => {
 input.classList.remove("shake");
 renderTfaCode();
 }, 600);
 }
});

document.getElementById("tfaCodeInput").addEventListener("keydown", (e) => {
 if (e.key === "Enter") document.getElementById("tfaVerifyBtn").click();
});

document.getElementById("tfaCancel").addEventListener("click", () => {
 pendingLoginUsername = null;
 twoFADialog.close();
});

document.getElementById("tfaContinueBtn").addEventListener("click", () => {
 if (pendingLoginUsername) {
 setSession(pendingLoginUsername);
 renderAuthUI();
 showAppShell();
 }
 pendingLoginUsername = null;
 twoFADialog.close();
});

// ====================================================================
// Home / landing screen
// ====================================================================
function showAppShell() {
 document.getElementById("homeScreen").classList.add("hidden");
 document.getElementById("appShell").classList.remove("hidden");
 // Always land on the Dashboard right after logging in, signing up, or
 // continuing as a guest, regardless of whatever tab was active before.
 document.querySelector('.tab-btn[data-tab="dashboard"]').click();
}
function showHomeScreen() {
 document.getElementById("appShell").classList.add("hidden");
 document.getElementById("homeScreen").classList.remove("hidden");
}

document.getElementById("homeSignUpBtn").addEventListener("click", () => document.getElementById("signUpBtn").click());
document.getElementById("homeLogInBtn").addEventListener("click", () => document.getElementById("logInBtn").click());
document.getElementById("homeGuestBtn").addEventListener("click", () => showAppShell());

// ---- Guest entry-limit gate ----
const guestLimitDialog = document.getElementById("guestLimitDialog");

guestLimitDialog.addEventListener("click", (e) => {
 if (e.target === guestLimitDialog) {
 guestLimitDialog.close();
 showHomeScreen();
 }
});
guestLimitDialog.addEventListener("cancel", () => showHomeScreen());

document.getElementById("guestLimitNotNowBtn").addEventListener("click", () => {
 guestLimitDialog.close();
 showHomeScreen();
});
document.getElementById("guestLimitSignUpBtn").addEventListener("click", () => {
 guestLimitDialog.close();
 document.getElementById("signUpBtn").click();
});
document.getElementById("guestLimitLogInBtn").addEventListener("click", () => {
 guestLimitDialog.close();
 document.getElementById("logInBtn").click();
});

// ====================================================================
// Wellness survey: shown once, right after a new account is created.
// Yes/No only — no follow-up detail is requested for sensitive questions.
// ====================================================================
const SURVEY_KEY = "journal_wellness_survey";
const surveyDialog = document.getElementById("surveyDialog");
let surveyAnswers = {};

function startSurvey() {
 surveyAnswers = {};
 const questions = t("surveyQuestions");
 const container = document.getElementById("surveyQuestions");
 container.innerHTML = questions
 .map((q, i) => {
 if (q.type === "text") {
 return `
 <div class="survey-question" data-index="${i}">
 <p>${escapeHtml(q.text)}</p>
 <textarea class="survey-text-input" data-index="${i}" rows="2"></textarea>
 </div>`;
 }
 return `
 <div class="survey-question" data-index="${i}">
 <p>${escapeHtml(q.text)}</p>
 <div class="survey-answers">
 <button type="button" class="survey-answer-btn" data-index="${i}" data-value="yes">
 <span class="check"></span> ${t("surveyYes")}
 </button>
 <button type="button" class="survey-answer-btn" data-index="${i}" data-value="no">
 <span class="check"></span> ${t("surveyNo")}
 </button>
 </div>
 </div>`;
 })
 .join("");

 container.querySelectorAll(".survey-answer-btn").forEach((btn) => {
 btn.addEventListener("click", () => {
 const idx = btn.dataset.index;
 surveyAnswers[idx] = btn.dataset.value;
 container.querySelectorAll(`.survey-answer-btn[data-index="${idx}"]`).forEach((b) => {
 b.classList.toggle("selected", b === btn);
 });
 updateSurveyCompleteVisibility(questions.length);
 });
 });

 container.querySelectorAll(".survey-text-input").forEach((input) => {
 input.addEventListener("input", () => {
 const idx = input.dataset.index;
 if (input.value.trim()) surveyAnswers[idx] = input.value.trim();
 else delete surveyAnswers[idx];
 updateSurveyCompleteVisibility(questions.length);
 });
 });

 document.getElementById("surveyHint").classList.add("hidden");
 document.getElementById("surveyCompleteBtn").classList.add("hidden");
 surveyDialog.showModal();
}

function updateSurveyCompleteVisibility(totalQuestions) {
 const allAnswered = Object.keys(surveyAnswers).length === totalQuestions;
 document.getElementById("surveyCompleteBtn").classList.toggle("hidden", !allAnswered);
 document.getElementById("surveyHint").classList.toggle("hidden", allAnswered);
}

document.getElementById("surveyCompleteBtn").addEventListener("click", () => {
 localStorage.setItem(scopedKey(SURVEY_KEY), JSON.stringify(surveyAnswers));
 surveyDialog.close();
 showAppShell();
});

// ====================================================================
// Profile: avatar, username, survey results, change password
// ====================================================================
const AVATAR_KEY = "journal_profile_avatar";
const AVATAR_PRESETS = [
 { id: "a", label: "A", color: "#7a2e2e" },
 { id: "b", label: "B", color: "#a67c3d" },
 { id: "c", label: "C", color: "#2e1f14" },
 { id: "d", label: "D", color: "#8b5a2b" },
 { id: "e", label: "E", color: "#5c4a3a" },
];
const profileDialog = document.getElementById("profileDialog");

function loadAvatar() {
 return JSON.parse(localStorage.getItem(scopedKey(AVATAR_KEY)) || 'null') || { type: "preset", value: "a" };
}
function saveAvatar(avatar) {
 localStorage.setItem(scopedKey(AVATAR_KEY), JSON.stringify(avatar));
}

function avatarHtml(avatar) {
 if (avatar.type === "upload") return `<img src="${avatar.value}" alt="" />`;
 const preset = AVATAR_PRESETS.find((p) => p.id === avatar.value) || AVATAR_PRESETS[0];
 return `<span class="avatar-letter" style="background:${preset.color}">${preset.label}</span>`;
}

function refreshAvatarUI() {
 const avatar = loadAvatar();
 const profileBtnEl = document.getElementById("profileBtn");
 const previewEl = document.getElementById("profileAvatarPreview");
 if (profileBtnEl) profileBtnEl.innerHTML = getSession() ? avatarHtml(avatar) : "Me";
 if (previewEl) previewEl.innerHTML = avatarHtml(avatar);
 document.querySelectorAll(".avatar-preset-btn").forEach((btn) => {
 btn.classList.toggle("selected", avatar.type === "preset" && avatar.value === btn.dataset.preset);
 });
}

function renderAvatarPresets() {
 const row = document.getElementById("avatarPresetRow");
 row.innerHTML = AVATAR_PRESETS.map((p) => `<button type="button" class="avatar-preset-btn" data-preset="${p.id}" style="background:${p.color}">${p.label}</button>`).join("");
 row.querySelectorAll(".avatar-preset-btn").forEach((btn) => {
 btn.addEventListener("click", () => {
 saveAvatar({ type: "preset", value: btn.dataset.preset });
 refreshAvatarUI();
 });
 });
}

document.getElementById("avatarUploadBtn").addEventListener("click", () => {
 document.getElementById("avatarUploadInput").click();
});

document.getElementById("avatarUploadInput").addEventListener("change", (e) => {
 const file = e.target.files[0];
 const errorEl = document.getElementById("avatarError");
 errorEl.classList.add("hidden");
 if (!file) return;
 if (file.size > 2 * 1024 * 1024) {
 errorEl.textContent = t("errAvatarTooLarge");
 errorEl.classList.remove("hidden");
 return;
 }
 const reader = new FileReader();
 reader.onload = () => {
 saveAvatar({ type: "upload", value: reader.result });
 refreshAvatarUI();
 };
 reader.readAsDataURL(file);
});

function renderProfileSurveyResults() {
 const container = document.getElementById("profileSurveyResults");
 const saved = JSON.parse(localStorage.getItem(scopedKey(SURVEY_KEY)) || "null");
 if (!saved) {
 container.innerHTML = `<p class="muted">${t("profileNoSurvey")}</p>`;
 return;
 }
 const questions = t("surveyQuestions");
 container.innerHTML = questions
 .map((q, i) => {
 const ans = saved[i];
 let label;
 if (q.type === "text") label = ans ? escapeHtml(ans) : "—";
 else label = ans === "yes" ? t("surveyAnswerYes") : ans === "no" ? t("surveyAnswerNo") : "—";
 return `<div class="survey-result-row"><span>${escapeHtml(q.text)}</span><span class="answer">${label}</span></div>`;
 })
 .join("");
}

function openProfile() {
 const username = getSession();
 if (!username) return;
 document.getElementById("profileUsername").textContent = username;
 renderAvatarPresets();
 refreshAvatarUI();
 renderProfileSurveyResults();
 document.getElementById("changePasswordForm").classList.add("hidden");
 document.getElementById("changePasswordError").classList.add("hidden");
 document.getElementById("changePasswordSuccess").classList.add("hidden");
 document.getElementById("changePasswordForm").reset();
 profileDialog.showModal();
}

document.getElementById("profileBtn").addEventListener("click", openProfile);
document.getElementById("profileCloseBtn").addEventListener("click", () => profileDialog.close());

document.getElementById("changePasswordToggleBtn").addEventListener("click", () => {
 document.getElementById("changePasswordForm").classList.toggle("hidden");
});

document.getElementById("changePasswordForm").addEventListener("submit", (e) => {
 e.preventDefault();
 const username = getSession();
 const current = document.getElementById("cpCurrentPassword").value;
 const next = document.getElementById("cpNewPassword").value;
 const confirm = document.getElementById("cpConfirmNewPassword").value;
 const errorEl = document.getElementById("changePasswordError");
 const successEl = document.getElementById("changePasswordSuccess");
 errorEl.classList.add("hidden");
 successEl.classList.add("hidden");

 const users = loadUsers();
 const user = users.find((u) => u.username === username);
 if (!user || user.passwordHash !== hashPassword(current)) {
 errorEl.textContent = t("errCurrentPasswordIncorrect");
 errorEl.classList.remove("hidden");
 return;
 }
 if (next.length < 4) {
 errorEl.textContent = t("errNewPasswordTooShort");
 errorEl.classList.remove("hidden");
 return;
 }
 if (next !== confirm) {
 errorEl.textContent = t("errNewPasswordMismatch");
 errorEl.classList.remove("hidden");
 return;
 }

 user.passwordHash = hashPassword(next);
 saveUsers(users);
 document.getElementById("changePasswordForm").reset();
 successEl.classList.remove("hidden");
});

// ====================================================================
// Journal calendar: pick days throughout the year to dedicate to journaling
// ====================================================================
const PLANNED_DAYS_KEY = "journal_planned_days";

function loadPlannedDays() {
 return new Set(JSON.parse(localStorage.getItem(scopedKey(PLANNED_DAYS_KEY)) || "[]"));
}
function savePlannedDays(set) {
 localStorage.setItem(scopedKey(PLANNED_DAYS_KEY), JSON.stringify(Array.from(set)));
}

function pad2(n) {
 return String(n).padStart(2, "0");
}
function dateKey(year, month, day) {
 return `${year}-${pad2(month + 1)}-${pad2(day)}`;
}

const calendarDialog = document.getElementById("calendarDialog");
let calViewYear = new Date().getFullYear();
let calViewMonth = new Date().getMonth();

function renderCalendar() {
 const plannedDays = loadPlannedDays();
 const first = new Date(calViewYear, calViewMonth, 1);
 const daysInMonth = new Date(calViewYear, calViewMonth + 1, 0).getDate();
 const startOffset = first.getDay();
 const todayKey = dateKey(new Date().getFullYear(), new Date().getMonth(), new Date().getDate());

 document.getElementById("calMonthYear").textContent = first.toLocaleDateString(localeTag(), {
 month: "long",
 year: "numeric",
 });

 const weekdaysEl = document.getElementById("calWeekdays");
 weekdaysEl.innerHTML = Array.from({ length: 7 }, (_, i) => {
 const d = new Date(2023, 0, i + 1); // a week starting on a Sunday
 return `<span>${d.toLocaleDateString(localeTag(), { weekday: "short" })}</span>`;
 }).join("");

 const gridEl = document.getElementById("calGrid");
 const cells = [];
 for (let i = 0; i < startOffset; i++) cells.push(`<div class="calendar-day empty"></div>`);
 for (let day = 1; day <= daysInMonth; day++) {
 const key = dateKey(calViewYear, calViewMonth, day);
 const classes = ["calendar-day"];
 if (key === todayKey) classes.push("today");
 if (plannedDays.has(key)) classes.push("planned");
 cells.push(`<div class="${classes.join(" ")}" data-date="${key}">${day}</div>`);
 }
 gridEl.innerHTML = cells.join("");

 gridEl.querySelectorAll(".calendar-day:not(.empty)").forEach((cell) => {
 cell.addEventListener("click", () => {
 const key = cell.dataset.date;
 const days = loadPlannedDays();
 if (days.has(key)) days.delete(key);
 else days.add(key);
 savePlannedDays(days);
 cell.classList.toggle("planned");
 updatePlannedSummary();
 });
 });

 updatePlannedSummary();
}

function updatePlannedSummary() {
 const plannedDays = loadPlannedDays();
 const inThisMonth = Array.from(plannedDays).filter((k) =>
 k.startsWith(`${calViewYear}-${pad2(calViewMonth + 1)}`)
 ).length;
 document.getElementById("calPlannedSummary").textContent = t("plannedSummary", { count: inThisMonth });
}

function openCalendar() {
 calViewYear = new Date().getFullYear();
 calViewMonth = new Date().getMonth();
 renderCalendar();
 calendarDialog.showModal();
}

document.getElementById("openCalendarBtn").addEventListener("click", openCalendar);
document.getElementById("calendarFab").addEventListener("click", openCalendar);

document.getElementById("calPrevBtn").addEventListener("click", () => {
 calViewMonth--;
 if (calViewMonth < 0) {
 calViewMonth = 11;
 calViewYear--;
 }
 renderCalendar();
});

document.getElementById("calNextBtn").addEventListener("click", () => {
 calViewMonth++;
 if (calViewMonth > 11) {
 calViewMonth = 0;
 calViewYear++;
 }
 renderCalendar();
});

document.getElementById("calCloseBtn").addEventListener("click", () => calendarDialog.close());

// ---- Monthly plan popup: shown the day a signed-in user saves their first entry ----
const MONTHLY_PLAN_SHOWN_KEY = "journal_monthly_plan_shown";
const monthlyPlanDialog = document.getElementById("monthlyPlanDialog");

function maybeShowMonthlyPlanPopup(isFirstEntryEver) {
 if (!isFirstEntryEver || !getSession() || localStorage.getItem(scopedKey(MONTHLY_PLAN_SHOWN_KEY))) return;
 localStorage.setItem(scopedKey(MONTHLY_PLAN_SHOWN_KEY), "true");
 const today = new Date();
 document.getElementById("monthlyPlanIntroText").textContent = t("monthlyPlanIntro", {
 date: today.toLocaleDateString(localeTag(), { month: "long", day: "numeric" }),
 });
 monthlyPlanDialog.showModal();
}

document.getElementById("monthlyPlanCloseBtn").addEventListener("click", () => monthlyPlanDialog.close());
document.getElementById("monthlyPlanChooseBtn").addEventListener("click", () => {
 monthlyPlanDialog.close();
 openCalendar();
});

// ====================================================================
// Entry search
// ====================================================================
const searchDialog = document.getElementById("searchDialog");

function highlightMatch(text, query) {
 const escaped = escapeHtml(text);
 if (!query) return escaped;
 const idx = escaped.toLowerCase().indexOf(query.toLowerCase());
 if (idx === -1) return escaped;
 return `${escaped.slice(0, idx)}<mark>${escaped.slice(idx, idx + query.length)}</mark>${escaped.slice(idx + query.length)}`;
}

function renderSearchResults() {
 const query = document.getElementById("searchInput").value.trim();
 const entries = loadEntries()
 .slice()
 .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
 const filtered = query ? entries.filter((e) => e.text.toLowerCase().includes(query.toLowerCase())) : entries;

 const resultsEl = document.getElementById("searchResults");
 if (filtered.length === 0) {
 resultsEl.innerHTML = `<p class="muted">${t(query ? "searchNoResults" : "noEntriesYet")}</p>`;
 return;
 }
 resultsEl.innerHTML = filtered
 .map(
 (e) => `<div class="entry-item">
 <div class="entry-meta">
 <span>${new Date(e.timestamp).toLocaleString(localeTag())} · ${timeFrameLabel(e.timeFrame)}</span>
 <span class="emotion-tag">${t(`emotion_${e.emotion}`)}</span>
 </div>
 <div>${highlightMatch(e.text, query)}</div>
 </div>`
 )
 .join("");
}

document.getElementById("searchFab").addEventListener("click", () => {
 document.getElementById("searchInput").value = "";
 renderSearchResults();
 searchDialog.showModal();
 document.getElementById("searchInput").focus();
});
document.getElementById("searchInput").addEventListener("input", renderSearchResults);
document.getElementById("searchCloseBtn").addEventListener("click", () => searchDialog.close());

// ---------- Live clock ----------
let lastTickTimeFrame = null;

function tickClock() {
 const now = new Date();
 const clockEl = document.getElementById("liveClock");
 const dateEl = document.getElementById("liveDate");
 if (clockEl) {
 clockEl.textContent = now.toLocaleTimeString(localeTag(), { hour: "2-digit", minute: "2-digit", second: "2-digit" });
 }
 if (dateEl) {
 dateEl.textContent = now.toLocaleDateString(localeTag(), { weekday: "short", month: "short", day: "numeric" });
 }

 // Keep the "Morning/Afternoon/Evening/Night" hint and today's progress in
 // sync with the actual wall clock, so they update live (e.g. right as the
 // time frame flips, or right after midnight) instead of only refreshing
 // on the next manual action.
 const nowFrame = currentTimeFrame(now);
 if (nowFrame !== lastTickTimeFrame) {
 lastTickTimeFrame = nowFrame;
 renderTimeFrameHint();
 renderProgress();
 }
}

// ---------- Entries reset confirmation (nature-themed redesign) ----------
// Instead of silently wiping old entries, ask first. Runs once per browser —
// gated behind a version flag so it never asks again either way.
const ENTRIES_RESET_VERSION = "nature-redesign-1";
const RESET_FLAG_KEY = "journal_reset_flag";

function hasAnyEntries() {
 return Object.keys(localStorage).some((k) => {
 if (!k.startsWith("journal_entries")) return false;
 try {
 return JSON.parse(localStorage.getItem(k) || "[]").length > 0;
 } catch {
 return false;
 }
 });
}

function wipeAllEntries() {
 Object.keys(localStorage)
 .filter((k) => k.startsWith("journal_entries"))
 .forEach((k) => localStorage.removeItem(k));
}

document.getElementById("resetConfirmClearBtn").addEventListener("click", () => {
 wipeAllEntries();
 localStorage.setItem(RESET_FLAG_KEY, ENTRIES_RESET_VERSION);
 document.getElementById("resetConfirmDialog").close();
 refreshUserScopedViews();
});

document.getElementById("resetConfirmKeepBtn").addEventListener("click", () => {
 localStorage.setItem(RESET_FLAG_KEY, ENTRIES_RESET_VERSION);
 document.getElementById("resetConfirmDialog").close();
});

// ====================================================================
// Click sounds: small synthesized blips on buttons/dropdowns (no audio
// files needed — generated on the fly with the Web Audio API).
// ====================================================================
let soundCtx = null;
function getSoundCtx() {
 const Ctx = window.AudioContext || window.webkitAudioContext;
 if (!Ctx) return null;
 if (!soundCtx) soundCtx = new Ctx();
 return soundCtx;
}

function playTone(freq, duration = 0.09) {
 const ctx = getSoundCtx();
 if (!ctx) return;
 const osc = ctx.createOscillator();
 const gain = ctx.createGain();
 osc.type = "sine";
 osc.frequency.value = freq;
 gain.gain.setValueAtTime(0.05, ctx.currentTime);
 gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + duration);
 osc.connect(gain).connect(ctx.destination);
 osc.start();
 osc.stop(ctx.currentTime + duration);
}

document.addEventListener("click", (e) => {
 if (e.target.closest("button")) playTone(640, 0.08);
});
document.addEventListener("change", (e) => {
 if (e.target.matches("select")) playTone(860, 0.09);
});

// ====================================================================
// Read Aloud: text-to-speech for blind/low-vision users, using the
// browser's built-in Speech Synthesis API — reads out whatever screen
// (or open dialog) is currently visible.
// ====================================================================
const ttsSupported = "speechSynthesis" in window;
let isReadingAloud = false;

function getReadAloudTarget() {
 const openDialog = document.querySelector("dialog[open]");
 if (openDialog) return openDialog;
 const homeScreen = document.getElementById("homeScreen");
 if (homeScreen && !homeScreen.classList.contains("hidden")) return homeScreen;
 const langSplash = document.getElementById("langSplashScreen");
 if (langSplash && !langSplash.classList.contains("hidden")) return langSplash;
 return document.querySelector(".tab-panel.active") || document.body;
}

function updateReadAloudUI() {
 const label = (isReadingAloud ? "🔇 " : "🔊 ") + (isReadingAloud ? t("stopReadingBtn") : t("readAloudBtn"));
 [document.getElementById("readAloudBtn"), document.getElementById("homeReadAloudBtn")].forEach((btn) => {
 if (!btn) return;
 btn.textContent = label;
 btn.classList.toggle("active", isReadingAloud);
 });
}

function toggleReadAloud() {
 if (!ttsSupported) return;
 if (isReadingAloud) {
 window.speechSynthesis.cancel();
 isReadingAloud = false;
 updateReadAloudUI();
 return;
 }
 const target = getReadAloudTarget();
 const text = target ? target.textContent.replace(/\s+/g, " ").trim() : "";
 if (!text) return;
 const utterance = new SpeechSynthesisUtterance(text);
 utterance.lang = localeTag();
 utterance.rate = 1;
 utterance.onend = () => {
 isReadingAloud = false;
 updateReadAloudUI();
 };
 utterance.onerror = () => {
 isReadingAloud = false;
 updateReadAloudUI();
 };
 window.speechSynthesis.speak(utterance);
 isReadingAloud = true;
 updateReadAloudUI();
}

[document.getElementById("readAloudBtn"), document.getElementById("homeReadAloudBtn")].forEach((btn) => {
 if (!btn) return;
 if (!ttsSupported) {
 btn.disabled = true;
 btn.title = "Text-to-speech isn't supported in this browser";
 } else {
 btn.addEventListener("click", toggleReadAloud);
 }
});

// ====================================================================
// Ambient music: a soft, looping cosmic drone generated locally with the
// Web Audio API — no external service, no audio files, works offline.
// Shared across the home screen and dashboard toggles.
// ====================================================================
const MUSIC_KEY = "journal_music_enabled";
let ambientNodes = null;
let ambientPlaying = false;

function startAmbientMusic() {
 const ctx = getSoundCtx();
 if (!ctx || ambientPlaying) return;

 const masterGain = ctx.createGain();
 masterGain.gain.setValueAtTime(0, ctx.currentTime);
 masterGain.gain.linearRampToValueAtTime(0.045, ctx.currentTime + 2);
 masterGain.connect(ctx.destination);

 const filter = ctx.createBiquadFilter();
 filter.type = "lowpass";
 filter.frequency.value = 700;
 filter.connect(masterGain);

 // a soft, spacey open chord (C3, G3, A3, E4)
 const freqs = [130.81, 196.0, 220.0, 329.63];
 const oscillators = freqs.map((freq, i) => {
 const osc = ctx.createOscillator();
 osc.type = i % 2 === 0 ? "sine" : "triangle";
 osc.frequency.value = freq;
 osc.detune.value = (Math.random() - 0.5) * 6;
 osc.connect(filter);
 osc.start();
 return osc;
 });

 // slow filter sweep for gentle movement, like a distant nebula drifting
 const lfo = ctx.createOscillator();
 lfo.frequency.value = 0.04;
 const lfoGain = ctx.createGain();
 lfoGain.gain.value = 250;
 lfo.connect(lfoGain).connect(filter.frequency);
 lfo.start();

 ambientNodes = { masterGain, filter, oscillators, lfo };
 ambientPlaying = true;
 updateMusicToggleUI();
}

function stopAmbientMusic() {
 if (!ambientNodes) return;
 const ctx = getSoundCtx();
 const { masterGain, oscillators, lfo } = ambientNodes;
 masterGain.gain.linearRampToValueAtTime(0, ctx.currentTime + 0.8);
 setTimeout(() => {
 oscillators.forEach((o) => o.stop());
 lfo.stop();
 }, 900);
 ambientNodes = null;
 ambientPlaying = false;
 updateMusicToggleUI();
}

function toggleAmbientMusic() {
 if (ambientPlaying) stopAmbientMusic();
 else startAmbientMusic();
 localStorage.setItem(MUSIC_KEY, ambientPlaying ? "true" : "false");
}

function updateMusicToggleUI() {
 const label = (ambientPlaying ? "🔇 " : "🎵 ") + (ambientPlaying ? t("musicOnBtn") : t("musicOffBtn"));
 [document.getElementById("homeMusicToggleBtn"), document.getElementById("dashMusicToggleBtn")].forEach((btn) => {
 if (!btn) return;
 btn.textContent = label;
 btn.classList.toggle("playing", ambientPlaying);
 });
}

document.getElementById("homeMusicToggleBtn").addEventListener("click", toggleAmbientMusic);
document.getElementById("dashMusicToggleBtn").addEventListener("click", toggleAmbientMusic);

// ---------- Init ----------
if (localStorage.getItem(RESET_FLAG_KEY) !== ENTRIES_RESET_VERSION) {
 if (hasAnyEntries()) {
 document.getElementById("resetConfirmDialog").showModal();
 } else {
 localStorage.setItem(RESET_FLAG_KEY, ENTRIES_RESET_VERSION);
 }
}

migrateLegacyKey("journal_entries", STORAGE_KEYS.entries);
migrateLegacyKey("journal_settings", STORAGE_KEYS.settings);
migrateLegacyKey("journal_planned_days", PLANNED_DAYS_KEY);
migrateLegacyKey("journal_monthly_plan_shown", MONTHLY_PLAN_SHOWN_KEY);

applyTheme(localStorage.getItem(THEME_KEY) || "light");
applyLanguage(currentLang());
renderAuthUI(); // also renders settings/time-frame hint/progress via refreshUserScopedViews()
buildLangSplash();
tickClock();
setInterval(tickClock, 1000);

