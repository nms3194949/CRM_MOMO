/**
 * ShareGo IG 發文器（sharego.club）
 * ------------------------------------------------------------
 * 讀 https://crm.momowinwin.com/ig/queue.json（由 Claude 排程產生），
 * 到時間的貼文用 Instagram API（Instagram 登入）發出：輪播／單張＋限動。
 * 發文紀錄、成效、帳號數字寫進 Google Sheet；失敗寄 email 通知。
 *
 * 指令碼屬性：
 *   IG_TOKEN_SHAREGO  必填，長效 token（程式會每週自動刷新）
 *   DRY_RUN           選填，"true" = 只檢查不發文（並行測試用）
 *   NOTIFY_SUCCESS    選填，"true" = 發文成功也寄信（失敗後重發成功一律寄信）
 *   SHEET_ID          選填，預設用 ShareGO 試算表
 *
 * 第一次使用：執行 setup()（建立 Sheet＋觸發器），看執行紀錄裡的 Sheet 網址。
 */

const CFG = {
  QUEUE_URL: 'https://crm.momowinwin.com/ig/queue.json',
  API: 'https://graph.instagram.com',
  MAX_LATE_HOURS: 6,        // 超過預定時間 6 小時還沒發就不發（標記 expired），避免舊貼文被補發
  POLL_SECONDS: 90,         // 等容器處理完成的最長秒數
  INSIGHT_DAYS: 30          // 抓最近幾天貼文的成效
};

// ============ 安裝 ============
function setup() {
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('IG_TOKEN_SHAREGO')) throw new Error('請先在指令碼屬性新增 IG_TOKEN_SHAREGO');
  let id = props.getProperty('SHEET_ID') || '1nkIW6FMzMDP31-Ch8zM56suONL21fwbLZfaO64NqXbw';  // ShareGO 試算表
  props.setProperty('SHEET_ID', id);
  if (!id) {
    const ss = SpreadsheetApp.create('ShareGo IG 發文紀錄');
    id = ss.getId();
    props.setProperty('SHEET_ID', id);
  }
  const ss = SpreadsheetApp.openById(id);
  ensureSheet_(ss, '發文紀錄', ['slug', '形式', '貼文 media id', '限動 media id', '貼文網址', '預定時間', '實際發文時間', '狀態', '訊息']);
  ensureSheet_(ss, '成效', ['抓取時間', 'media id', 'slug', '發文日期', '形式', '觸及', '收藏', '分享', '按讚', '留言', '總互動', '觀看', '帶來追蹤', '個人檔案瀏覽', '貼文網址']);
  ensureSheet_(ss, '帳號', ['日期', '追蹤者', '貼文數']);
  const def = ss.getSheetByName('工作表1') || ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(def);  // 只刪空白的預設分頁

  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('runQueue').timeBased().everyMinutes(10).create();
  ScriptApp.newTrigger('collectInsights').timeBased().atHour(9).everyDays(1).inTimezone('Asia/Taipei').create();
  ScriptApp.newTrigger('refreshToken').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(3).inTimezone('Asia/Taipei').create();
  Logger.log('✅ 設定完成。Sheet：' + ss.getUrl());
  Logger.log('觸發器：runQueue 每 10 分鐘、collectInsights 每天 9 點、refreshToken 每週日 3 點');
  Logger.log('DRY_RUN = ' + (isDry_() ? 'true（只檢查不發文）' : 'false（會正式發文）'));
}

// ============ 發文 ============
function runQueue() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const queue = fetchQueue_();
    if (!queue.length) return;
    const log = logSheet_();
    confirmPending_(queue, log);                               // 先處理上次「待確認」的貼文
    const done = loggedSlugs_(log);
    const now = new Date();
    queue.forEach(item => {
      if (!item.slug || done[item.slug]) return;
      const at = new Date(item.publish_at);
      if (isNaN(at) || at > now) return;                       // 還沒到時間
      if ((now - at) / 36e5 > CFG.MAX_LATE_HOURS) {           // 太舊不補發
        log.appendRow([item.slug, item.type, '', '', '', fmt_(at), '', 'expired', '超過 ' + CFG.MAX_LATE_HOURS + ' 小時未發，略過']);
        return;
      }
      publishItem_(item, log, at);
    });
  } finally { lock.releaseLock(); }
}

function publishItem_(item, log, at) {
  const dry = isDry_();
  try {
    validateItem_(item);
    if (dry) {
      log.appendRow([item.slug, item.type, '', '', '', fmt_(at), fmt_(new Date()), 'dry-run', '檢查通過：' + item.images.length + ' 張圖' + (item.story_url ? '＋限動' : '')]);
      return;
    }
    const ig = igUserId_();
    let creation;
    if (item.type === 'carousel') {
      const children = item.images.map(u => api_('post', '/' + ig + '/media', { image_url: u, is_carousel_item: 'true' }).id);
      children.forEach(waitReady_);
      creation = api_('post', '/' + ig + '/media', { media_type: 'CAROUSEL', children: children.join(','), caption: item.caption || '' }).id;
    } else {
      creation = api_('post', '/' + ig + '/media', { image_url: item.images[0], caption: item.caption || '' }).id;
    }
    waitReady_(creation);
    const mediaId = publishSafe_(ig, creation);
    let permalink = '';
    try { permalink = api_('get', '/' + mediaId, { fields: 'permalink' }).permalink || ''; } catch (e) {}

    const story = publishStory_(ig, item);
    const storyId = story.id, note = story.note;
    log.appendRow([item.slug, item.type, mediaId, storyId, permalink, fmt_(at), fmt_(new Date()), 'published', note]);
    // 失敗過的貼文重發成功一定要通知；其他成功只有 NOTIFY_SUCCESS = "true" 才寄
    const retried = prop_('FAILED_' + item.slug);
    if (retried || prop_('NOTIFY_SUCCESS') === 'true') {
      notify_((retried ? '重試成功，已發文：' : '已發文：') + item.slug, permalink + (note ? '\n' + note : '') + '\n\n' + (item.caption || ''));
    }
    if (retried) PropertiesService.getScriptProperties().deleteProperty('FAILED_' + item.slug);
  } catch (e) {
    if (e.pending) {   // 可能其實已發出：先不寄失敗信，之後每 10 分鐘到 IG 帳號查
      log.appendRow([item.slug, item.type, '', '', '', fmt_(at), fmt_(new Date()), 'checking', e.message]);
      return;
    }
    log.appendRow([item.slug, item.type, '', '', '', fmt_(at), fmt_(new Date()), 'failed', e.message]);
    PropertiesService.getScriptProperties().setProperty('FAILED_' + item.slug, '1');  // 記住失敗過；刪列重發成功時要通知
    notify_('IG 發文失敗：' + item.slug, e.message + '\n\n重發前先到 IG 確認貼文沒有發出，避免重複。\n要重發：到「發文紀錄」刪掉這一列，10 分鐘內會自動重試（需在預定時間 ' + CFG.MAX_LATE_HOURS + ' 小時內）。');
  }
}

function publishStory_(ig, item) {
  if (!item.story_url) return { id: '', note: '' };
  try {
    const sc = api_('post', '/' + ig + '/media', { image_url: item.story_url, media_type: 'STORIES' }).id;
    Utilities.sleep(20000);   // 貼文和限動之間留 20 秒，避免被判定短時間大量呼叫
    waitReady_(sc);
    return { id: publishSafe_(ig, sc, 'stories'), note: '' };
  } catch (e) {
    notify_('限動發布失敗：' + item.slug, e.message);
    return { id: '', note: '限動失敗：' + e.message };
  }
}

// 「checking」列：到帳號最近的貼文裡找同一段 caption。找到＝已發出；超過 1 小時仍沒有＝真的失敗。
function confirmPending_(queue, log) {
  log.getDataRange().getValues().forEach((row, i) => {
    if (row[7] !== 'checking') return;
    const item = queue.filter(q => q.slug === row[0])[0];
    if (!item) return;
    const at = new Date(item.publish_at);
    const hours = (new Date() - at) / 36e5;
    const norm = s => String(s || '').replace(/\s+/g, '');
    let ig, found;
    try {
      ig = igUserId_();
      const list = api_('get', '/' + ig + '/media', { fields: 'id,caption,permalink,timestamp', limit: '10' }).data || [];
      // IG 時間格式是 +0000，轉成 +00:00 才能穩定解析
      found = list.filter(m => norm(m.caption) === norm(item.caption) &&
        new Date(String(m.timestamp).replace(/\+0000$/, '+00:00')) >= new Date(at.getTime() - 5 * 60000))[0];
    } catch (e) {
      if (hours <= CFG.MAX_LATE_HOURS) return;                  // 查詢也被限流：下次再查
      log.getRange(i + 1, 8, 1, 2).setValues([['failed', '無法確認是否發出：' + e.message]]);
      notify_('IG 發文無法確認：' + item.slug, '請到 IG 看貼文在不在。在的話不用做任何事。\n\n' + e.message);
      return;
    }
    if (found) {
      log.getRange(i + 1, 3).setValue(found.id);                // 先寫狀態，避免之後出錯時重複發限動
      log.getRange(i + 1, 5).setValue(found.permalink || '');
      log.getRange(i + 1, 8, 1, 2).setValues([['published', '已到 IG 確認發出']]);
      const story = publishStory_(ig, item);
      log.getRange(i + 1, 4).setValue(story.id);
      if (story.note) log.getRange(i + 1, 9).setValue(story.note);
      notify_('已確認發出：' + item.slug, (found.permalink || '') + (story.note ? '\n' + story.note : ''));
    } else if (hours > 1) {
      log.getRange(i + 1, 8).setValue('failed');
      PropertiesService.getScriptProperties().setProperty('FAILED_' + item.slug, '1');
      notify_('IG 發文失敗：' + item.slug, '已查過 IG 帳號，超過 1 小時仍找不到這則貼文。\n要重發：到「發文紀錄」刪掉這一列（需在預定時間 ' + CFG.MAX_LATE_HOURS + ' 小時內）。');
    }
  });
}

function validateItem_(item) {
  if (!['carousel', 'image'].includes(item.type)) throw new Error('type 只能是 carousel 或 image');
  if (!Array.isArray(item.images) || !item.images.length) throw new Error('沒有圖片');
  if (item.type === 'carousel' && (item.images.length < 2 || item.images.length > 10)) throw new Error('輪播需要 2～10 張圖');
  if ((item.caption || '').length > 2200) throw new Error('caption 超過 2200 字');
  const urls = item.images.concat(item.story_url ? [item.story_url] : []);
  urls.forEach(u => {
    const r = UrlFetchApp.fetch(u, { method: 'get', muteHttpExceptions: true, followRedirects: true });
    const type = String(r.getHeaders()['Content-Type'] || r.getHeaders()['content-type'] || '');
    if (r.getResponseCode() !== 200 || type.indexOf('jpeg') < 0) throw new Error('圖片無法讀取或不是 JPEG：' + u + '（' + r.getResponseCode() + ' ' + type + '）');
  });
}

// 2026-12-09：輪詢從每 3 秒改成先等 5 秒、之後每 8 秒，減少短時間內的 API 呼叫次數
function waitReady_(containerId) {
  const end = Date.now() + CFG.POLL_SECONDS * 1000;
  Utilities.sleep(5000);
  while (Date.now() < end) {
    const s = api_('get', '/' + containerId, { fields: 'status_code,status' });
    if (s.status_code === 'FINISHED' || s.status_code === 'PUBLISHED') return;
    if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error('容器處理失敗：' + containerId + ' ' + (s.status || s.status_code));
    Utilities.sleep(8000);
  }
  throw new Error('容器處理逾時：' + containerId);
}

// media_publish 有時回傳 request limit（code 4/2207051）但其實已經發出去。
// 出錯時等 15 秒查容器狀態：PUBLISHED 就當成功，並找出剛發出的 media id。
function publishSafe_(ig, creationId, edge) {
  try {
    return api_('post', '/' + ig + '/media_publish', { creation_id: creationId }).id;
  } catch (e) {
    Utilities.sleep(15000);
    let st = {};
    try { st = api_('get', '/' + creationId, { fields: 'status_code' }); } catch (e2) {}
    if (st.status_code !== 'PUBLISHED') {
      e.pending = /code 4\b|2207051/.test(e.message);          // 限流錯誤：查不到不代表沒發出
      throw e;
    }
    let id = '';
    try { id = ((api_('get', '/' + ig + '/' + (edge || 'media'), { fields: 'id', limit: '1' }).data || [])[0] || {}).id || ''; } catch (e3) {}
    return id || ('已發出（' + creationId + '）');
  }
}

// ============ 成效 ============
function collectInsights() {
  const ss = ss_();
  const sh = ss.getSheetByName('成效');
  const slugByMedia = {};
  logSheet_().getDataRange().getValues().slice(1).forEach(r => { if (r[2]) slugByMedia[String(r[2])] = r[0]; });
  const since = Math.floor(Date.now() / 1000) - CFG.INSIGHT_DAYS * 86400;
  const ig = igUserId_();
  const list = api_('get', '/' + ig + '/media', { fields: 'id,timestamp,media_type,permalink', since: String(since), limit: '50' }).data || [];
  const now = fmt_(new Date());
  const rows = list.map(m => {
    const v = mediaInsights_(m.id);
    return [now, m.id, slugByMedia[m.id] || '', fmt_(new Date(m.timestamp)), m.media_type,
      v.reach, v.saved, v.shares, v.likes, v.comments, v.total_interactions, v.views, v.follows, v.profile_visits, m.permalink];
  });
  if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
  const acc = api_('get', '/me', { fields: 'followers_count,media_count' });
  ss.getSheetByName('帳號').appendRow([fmt_(new Date()).slice(0, 10), acc.followers_count, acc.media_count]);
}

function mediaInsights_(id) {
  const sets = [
    'reach,saved,shares,likes,comments,total_interactions,views,follows,profile_visits',
    'reach,saved,shares,likes,comments,total_interactions,views',
    'reach,saved,likes,comments'
  ];
  for (const metric of sets) {
    try {
      const out = {};
      (api_('get', '/' + id + '/insights', { metric }).data || []).forEach(d => {
        out[d.name] = d.values ? d.values[0].value : (d.total_value ? d.total_value.value : '');
      });
      return out;
    } catch (e) { /* 這個組合不支援就換下一組 */ }
  }
  return {};
}

// ============ Token ============
function refreshToken() {
  const props = PropertiesService.getScriptProperties();
  const r = UrlFetchApp.fetch(CFG.API + '/refresh_access_token?grant_type=ig_refresh_token&access_token=' + props.getProperty('IG_TOKEN_SHAREGO'), { muteHttpExceptions: true });
  const b = JSON.parse(r.getContentText());
  if (r.getResponseCode() !== 200 || !b.access_token) {
    notify_('IG token 刷新失敗', '請到 Meta 開發者後台重新產生 sharego.club 的權杖，貼到指令碼屬性 IG_TOKEN_SHAREGO。\n\n' + r.getContentText());
    return;
  }
  props.setProperty('IG_TOKEN_SHAREGO', b.access_token);
  props.setProperty('TOKEN_REFRESHED_AT', new Date().toISOString());
  Logger.log('✅ token 已刷新，有效 ' + Math.round(b.expires_in / 86400) + ' 天');
}

// ============ 工具 ============
function api_(method, path, params) {
  const token = prop_('IG_TOKEN_SHAREGO');
  const opt = { method, muteHttpExceptions: true };
  let url = CFG.API + path;
  const p = Object.assign({}, params || {}, { access_token: token });
  if (method === 'get') url += '?' + Object.keys(p).map(k => k + '=' + encodeURIComponent(p[k])).join('&');
  else opt.payload = p;
  const r = UrlFetchApp.fetch(url, opt);
  const text = r.getContentText();
  let body; try { body = JSON.parse(text); } catch (e) { body = { raw: text }; }
  if (r.getResponseCode() >= 400 || body.error) {
    const msg = body.error ? (body.error.message + '（code ' + body.error.code + (body.error.error_subcode ? '/' + body.error.error_subcode : '') + '）') : text;
    throw new Error(String(msg).split(token).join('***'));
  }
  return body;
}

function fetchQueue_() {
  const r = UrlFetchApp.fetch(CFG.QUEUE_URL + '?t=' + Date.now(), { muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) return [];
  try { const j = JSON.parse(r.getContentText()); return Array.isArray(j) ? j : (j.items || []); } catch (e) { return []; }
}

function igUserId_() {
  const c = CacheService.getScriptCache();
  let id = c.get('ig_user_id');
  if (!id) { id = String(api_('get', '/me', { fields: 'user_id' }).user_id); c.put('ig_user_id', id, 21600); }
  return id;
}

function loggedSlugs_(sh) {
  const m = {};
  sh.getDataRange().getValues().slice(1).forEach(r => {
    if (r[0] && ['published', 'expired', 'failed', 'checking'].includes(r[7])) m[r[0]] = true;
    if (r[0] && r[7] === 'dry-run' && isDry_()) m[r[0]] = true;
  });
  return m;
}

function ensureSheet_(ss, name, head) {
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sh.getLastRow() === 0) { sh.appendRow(head); sh.setFrozenRows(1); sh.getRange(1, 1, 1, head.length).setFontWeight('bold'); }
  return sh;
}
function ss_() { return SpreadsheetApp.openById(prop_('SHEET_ID')); }
function logSheet_() { return ss_().getSheetByName('發文紀錄'); }
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }
function isDry_() { return prop_('DRY_RUN') === 'true'; }
function fmt_(d) { return Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM-dd HH:mm'); }
function notify_(subject, body) { MailApp.sendEmail(Session.getEffectiveUser().getEmail(), '[ShareGo IG] ' + subject, body); }

// 手動測試：只看待發清單和檢查結果，不發文
function testQueue() {
  const q = fetchQueue_();
  Logger.log('待發清單 ' + q.length + ' 則');
  q.forEach(i => {
    try { validateItem_(i); Logger.log('✅ ' + i.slug + '｜' + i.type + '｜' + i.publish_at + '｜' + i.images.length + ' 張' + (i.story_url ? '＋限動' : '')); }
    catch (e) { Logger.log('❌ ' + i.slug + '：' + e.message); }
  });
}

// 手動測試：確認 token 有效、帳號有發文權限（只建立草稿容器，不會發布）
function testIgPermission() {
  const token = PropertiesService.getScriptProperties().getProperty('IG_TOKEN_SHAREGO');
  if (!token) throw new Error('請先在指令碼屬性新增 IG_TOKEN_SHAREGO');
  const mask = s => String(s).split(token).join('***');
  const call = (url, payload) => {
    const opt = { method: payload ? 'post' : 'get', muteHttpExceptions: true };
    if (payload) opt.payload = payload;
    const r = UrlFetchApp.fetch(url, opt);
    return { code: r.getResponseCode(), body: r.getContentText() };
  };

  // 1. 確認帳號
  const me = call('https://graph.instagram.com/me?fields=user_id,username,account_type&access_token=' + token);
  Logger.log('1 帳號：' + me.code + ' ' + mask(me.body));
  if (me.code !== 200) { Logger.log('❌ token 無效或已過期'); return; }
  const info = JSON.parse(me.body);

  // 2. 建立草稿容器（不會發布，24 小時後自動清除）
  const c = call('https://graph.instagram.com/' + info.user_id + '/media', {
    image_url: 'https://crm.momowinwin.com/ig/pin/a-intro-01.jpg',
    caption: '權限測試（不會發布）',
    access_token: token
  });
  Logger.log('2 建立草稿：' + c.code + ' ' + mask(c.body));

  Logger.log(c.code === 200
    ? '✅ 結論：帳號 ' + info.username + '（' + info.account_type + '），可以發文'
    : '❌ 結論：帳號 ' + info.username + '，沒有發文權限，看上面第 2 行的錯誤訊息');
}
