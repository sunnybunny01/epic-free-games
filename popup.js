/* ===== Epic 免费游戏助手 - Popup 逻辑 ===== */

// DOM 元素
const loading     = document.getElementById('loading');
const gameList    = document.getElementById('gameList');
const emptyState  = document.getElementById('emptyState');
const errorState  = document.getElementById('errorState');
const errorText   = document.getElementById('errorText');
const statusDot   = document.getElementById('statusDot');
const statusText  = document.getElementById('statusText');
const btnCheck    = document.getElementById('btnCheck');
const btnText     = document.getElementById('btnText');
const versionEl   = document.getElementById('version');

// 状态标签映射
const STATUS_LABEL = {
  claimed:         '已领取',
  already_claimed: '已领取（之前）',
  already_owned:   '已拥有',
  available:       '可领取',
  need_manual:     '待领取',
  blocked:         '待手动完成',
  failed:          '领取失败'
};

// 状态图标映射
const STATUS_ICON = {
  claimed:         '✅',
  already_claimed: '✔️',
  already_owned:   '✔️',
  available:       '🎁',
  need_manual:     '🎁',
  blocked:         '⚠️',
  failed:          '❌'
};

// 需要用户操作的“待领取”状态
const ACTIONABLE = new Set(['available', 'need_manual', 'blocked', 'failed']);

// ===== 初始化 =====
document.addEventListener('DOMContentLoaded', () => {
  versionEl.textContent = `v${chrome.runtime.getManifest().version}`;

  loadData();
  btnCheck.addEventListener('click', handleCheck);

  // 领取结果由 background 写入 storage，popup 打开时同步刷新
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (btnCheck.disabled) return; // 正在检查时忽略，避免界面闪烁
    if (changes.latestResult?.newValue) {
      renderResult(changes.latestResult.newValue);
    }
  });
});

/** 从 storage 加载上次检查结果 */
async function loadData() {
  const resp = await chrome.runtime.sendMessage({ action: 'getData' });

  if (!resp?.latestResult) {
    // 没有历史数据，自动执行一次检查
    handleCheck();
    return;
  }

  renderResult(resp.latestResult);
}

/** 执行检查 */
async function handleCheck() {
  setLoading(true);

  const result = await chrome.runtime.sendMessage({ action: 'checkNow' });

  setLoading(false);
  renderResult(result);
}

/** 设置加载状态 */
function setLoading(isLoading) {
  loading.style.display = isLoading ? 'flex' : 'none';
  gameList.style.display = 'none';
  emptyState.style.display = 'none';
  errorState.style.display = 'none';

  btnCheck.disabled = isLoading;
  btnText.textContent = isLoading ? '正在检查...' : '立即检查';

  if (isLoading) {
    statusDot.className = 'status-dot loading';
    statusText.textContent = '正在检查免费游戏...';
  }
}

/** 渲染结果 */
function renderResult(result) {
  if (!result) {
    showError('暂无数据，请点击"立即检查"');
    return;
  }

  // 有错误
  if (result.error) {
    showError(result.error);
    return;
  }

  const { freeGames, upcomingGames, results, timestamp } = result;

  // 没有免费游戏也没有预告
  if ((!freeGames || freeGames.length === 0) && (!upcomingGames || upcomingGames.length === 0)) {
    showEmpty();
    return;
  }

  // 有游戏列表
  showGameList(results || freeGames, upcomingGames || []);
  updateStatusBar(results, timestamp);
}

/** 显示游戏列表 */
function showGameList(results, upcomingGames) {
  loading.style.display = 'none';
  errorState.style.display = 'none';
  emptyState.style.display = 'none';
  gameList.style.display = 'block';

  gameList.innerHTML = '';

  // --- 本周免费游戏 ---
  for (const item of results) {
    const card = document.createElement('div');
    card.className = 'game-card';

    const freeUntil = item.freeUntil
      ? new Date(item.freeUntil).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })
      : '';

    const status = item.status || 'unknown';
    const statusLabel = STATUS_LABEL[status] || status;
    const statusIcon = STATUS_ICON[status] || '❓';

    const noteText = item.note || item.error || '';
    const noteHtml = noteText
      ? `<div class="game-meta game-note">${escapeHtml(noteText)}</div>`
      : '';

    const priceHtml = item.originalPrice
      ? `<div class="game-meta">原价：${escapeHtml(item.originalPrice)}</div>`
      : '';

    card.innerHTML = `
      <img class="game-img" src="${item.imageUrl || ''}" alt="" onerror="this.style.display='none'">
      <div class="game-info">
        <div class="game-title">
          <a href="${item.storeUrl || '#'}" target="_blank">${escapeHtml(item.title)}</a>
        </div>
        ${priceHtml}
        <div class="game-meta">免费领取截止：${freeUntil || '未知'}</div>
        <span class="game-status ${status}">${statusIcon} ${statusLabel}</span>
        ${noteHtml}
      </div>
    `;

    // 待领取的游戏：一键打开商品页 + 手动标记
    if (ACTIONABLE.has(status) && (item.storeUrl || item.purchaseUrl)) {
      const info = card.querySelector('.game-info');
      const actions = document.createElement('div');
      actions.className = 'card-actions';

      const claimBtn = document.createElement('button');
      claimBtn.className = 'claim-btn';
      claimBtn.textContent = '一键领取';
      claimBtn.addEventListener('click', () => openClaim(item, claimBtn));

      const markBtn = document.createElement('button');
      markBtn.className = 'mark-btn';
      markBtn.textContent = '我已领取';
      markBtn.addEventListener('click', () => markClaimed(item, markBtn));

      actions.append(claimBtn, markBtn);
      info.appendChild(actions);
    }

    gameList.appendChild(card);
  }

  // --- 下周预告 ---
  if (upcomingGames.length > 0) {
    const divider = document.createElement('div');
    divider.className = 'section-divider';
    divider.innerHTML = '<span>下周免费预告</span>';
    gameList.appendChild(divider);

    for (const item of upcomingGames) {
      const card = document.createElement('div');
      card.className = 'game-card upcoming';

      const freeFrom = item.freeFrom
        ? new Date(item.freeFrom).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })
        : '';
      const freeUntil = item.freeUntil
        ? new Date(item.freeUntil).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })
        : '';

      const priceHtml = item.originalPrice
        ? `<div class="game-meta">原价：${escapeHtml(item.originalPrice)}</div>`
        : '';

      card.innerHTML = `
        <img class="game-img" src="${item.imageUrl || ''}" alt="" onerror="this.style.display='none'">
        <div class="game-info">
          <div class="game-title">
            <a href="${item.storeUrl || '#'}" target="_blank">${escapeHtml(item.title)}</a>
          </div>
          ${priceHtml}
          <div class="game-meta">免费时间：${freeFrom || '未知'} ~ ${freeUntil || '未知'}</div>
          <span class="game-status upcoming-tag">即将免费</span>
        </div>
      `;

      gameList.appendChild(card);
    }
  }
}

/** 打开结算页，由页面内助手完成点击 */
async function openClaim(item, btn) {
  btn.disabled = true;
  btn.textContent = '正在打开...';

  try {
    await chrome.runtime.sendMessage({
      action: 'openClaim',
      offerId: item.offerId,
      title: item.title,
      url: item.storeUrl || item.purchaseUrl
    });

    btn.textContent = '已打开领取页';
    statusDot.className = 'status-dot loading';
    statusText.textContent = '已打开商店页面并在页内领取，如出现验证请手动完成';
  } catch (err) {
    btn.disabled = false;
    btn.textContent = '一键领取';
    statusText.textContent = `打开领取页失败：${err.message}`;
  }
}

/** 手动标记已领取 */
async function markClaimed(item, btn) {
  btn.disabled = true;

  try {
    await chrome.runtime.sendMessage({ action: 'markClaimed', offerId: item.offerId });
    btn.textContent = '已标记';
    loadData();
  } catch {
    btn.disabled = false;
  }
}

/** 更新状态栏 */
function updateStatusBar(results, timestamp) {
  const pending = (results || []).filter(r => ACTIONABLE.has(r.status)).length;
  const claimed = (results || []).filter(r => r.status === 'claimed').length;

  if (pending > 0) {
    statusDot.className = 'status-dot warning';
    statusText.textContent = `有 ${pending} 款免费游戏待领取`;
  } else if (claimed > 0) {
    statusDot.className = 'status-dot success';
    statusText.textContent = `已领取 ${claimed} 款游戏`;
  } else {
    statusDot.className = 'status-dot success';
    statusText.textContent = '所有免费游戏均已领取';
  }

  if (timestamp) {
    const time = new Date(timestamp).toLocaleString('zh-CN', {
      month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit'
    });
    statusText.textContent += ` · 更新于 ${time}`;
  }
}

/** 显示空状态 */
function showEmpty() {
  loading.style.display = 'none';
  gameList.style.display = 'none';
  errorState.style.display = 'none';
  emptyState.style.display = 'flex';

  statusDot.className = 'status-dot warning';
  statusText.textContent = '暂未检测到免费游戏';
}

/** 显示错误 */
function showError(msg) {
  loading.style.display = 'none';
  gameList.style.display = 'none';
  emptyState.style.display = 'none';
  errorState.style.display = 'flex';
  errorText.textContent = msg;

  statusDot.className = 'status-dot error';
  statusText.textContent = '发生错误';
}

/** HTML 转义 */
function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}
