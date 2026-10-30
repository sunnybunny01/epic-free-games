/* ============================================================
   Epic 免费游戏助手 - Background Service Worker (v1.2)
   检测 Epic Games Store 每周免费游戏，并登记页面内领取任务
   ============================================================ */

// ===== 常量配置 =====
const FREE_GAMES_API = 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions';
const CHECK_ALARM = 'epic-free-check';
const CHECK_INTERVAL_MINUTES = 8 * 60; // 每 8 小时检查一次
const PENDING_TTL_MS = 15 * 60 * 1000; // 领取任务有效期（预留登录时间）
const PENDING_STATUSES = ['available', 'need_manual', 'blocked', 'failed'];

// ===== 数据获取函数 =====

/**
 * 查询本周免费游戏列表
 * 使用 Epic 的 freeGamesPromotions REST API（公开接口，无需认证）
 */
async function fetchFreeGames() {
  try {
    const params = new URLSearchParams({
      locale: 'zh-CN',
      country: 'CN',
      allowCountries: 'CN'
    });

    const resp = await fetch(`${FREE_GAMES_API}?${params}`, {
      method: 'GET',
      credentials: 'include'
    });

    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${resp.statusText}`);

    const data = await resp.json();

    // 即使有部分字段报 404 错误（如某些游戏的 offerMappings），
    // 只要 data 里有有效数据就算成功
    if (data.errors && !data.data) {
      throw new Error(data.errors[0]?.message || '查询失败');
    }

    const elements = data?.data?.Catalog?.searchStore?.elements || [];
    const now = new Date();
    const games = [];
    const upcoming = [];

    for (const el of elements) {
      // 解析游戏页面 slug（当前和预告共用）
      let productSlug = el.productSlug || el.urlSlug;
      const mappings = el.catalogNs?.mappings;
      if (mappings?.length) {
        const home = mappings.find(m => m.pageType === 'productHome');
        if (home) productSlug = home.pageSlug;
      }

      const imageUrl = (el.keyImages || []).find(k => k.type === 'OfferImageWide')?.url
                     || (el.keyImages || []).find(k => k.type === 'Thumbnail')?.url
                     || '';

      const originalPrice = el.price?.totalPrice?.fmtPrice?.originalPrice || '';

      const storeUrl = `https://store.epicgames.com/p/${productSlug}`;

      // --- 当前免费游戏 ---
      const promoGroups = el.promotions?.promotionalOffers || [];
      let currentOffer = null;

      for (const group of promoGroups) {
        const offers = group?.promotionalOffers || [];
        for (const offer of offers) {
          const discount = offer?.discountSetting?.discountPercentage;
          if (discount === 0) {
            const start = new Date(offer.startDate);
            const end = new Date(offer.endDate);
            if (now >= start && now <= end) {
              currentOffer = offer;
              break;
            }
          }
        }
        if (currentOffer) break;
      }

      if (currentOffer) {
        games.push({
          title: el.title,
          namespace: el.namespace,
          offerId: el.id,
          description: el.description || '',
          imageUrl,
          originalPrice,
          storeUrl,
          // 结算页必须使用不带语言前缀的路径，带 /zh-CN/ 会被重定向并返回 400
          purchaseUrl: `https://store.epicgames.com/purchase?offers=1-${el.namespace}-${el.id}`,
          freeUntil: currentOffer.endDate
        });
      }

      // --- 下周预告游戏 ---
      const upcomingGroups = el.promotions?.upcomingPromotionalOffers || [];
      let upcomingOffer = null;

      for (const group of upcomingGroups) {
        const offers = group?.promotionalOffers || [];
        for (const offer of offers) {
          if (offer?.discountSetting?.discountPercentage === 0) {
            upcomingOffer = offer;
            break;
          }
        }
        if (upcomingOffer) break;
      }

      if (upcomingOffer) {
        upcoming.push({
          title: el.title,
          imageUrl,
          originalPrice,
          storeUrl,
          freeFrom: upcomingOffer.startDate,
          freeUntil: upcomingOffer.endDate
        });
      }
    }

    console.log(`[Epic助手] 当前免费 ${games.length} 款:`, games.map(g => g.title));
    console.log(`[Epic助手] 下周预告 ${upcoming.length} 款:`, upcoming.map(g => g.title));
    return { games, upcoming };
  } catch (err) {
    console.error('[Epic助手] 获取免费游戏列表失败:', err);
    return null;
  }
}

// ===== 领取：页面内代点 =====

/**
 * 打开游戏商品页并登记待领取任务。
 * 直接打开 /purchase 结算页在未登录时会返回 400（Account id is missing），
 * 所以先打开商品页：由 claim-helper.js 点击「获取」，Epic 自己会处理登录与结算。
 */
async function openClaimTab({ offerId, title, url }) {
  if (!offerId || !url) {
    throw new Error('缺少领取参数');
  }

  await chrome.storage.session.set({
    pendingClaim: {
      offerId,
      title: title || '',
      url,
      createdAt: Date.now()
    }
  });

  const tab = await chrome.tabs.create({ url, active: true });
  const { pendingClaim } = await chrome.storage.session.get('pendingClaim');

  if (pendingClaim && pendingClaim.offerId === offerId) {
    await chrome.storage.session.set({
      pendingClaim: { ...pendingClaim, tabId: tab.id }
    });
  }

  return { ok: true, tabId: tab.id };
}

/** content script 询问：当前标签页是否属于一个待领取任务 */
async function getClaimContext(sender, url) {
  const { pendingClaim } = await chrome.storage.session.get('pendingClaim');

  if (!pendingClaim) return { active: false };
  if (Date.now() - pendingClaim.createdAt > PENDING_TTL_MS) return { active: false };

  const sameTab = typeof pendingClaim.tabId === 'number' && pendingClaim.tabId === sender.tab?.id;
  const sameUrl = typeof url === 'string' && url.includes(pendingClaim.offerId);

  if (!sameTab && !sameUrl) return { active: false };

  return { active: true, offerId: pendingClaim.offerId, title: pendingClaim.title };
}

/** content script 回报领取结果 */
async function handleClaimResult(sender, msg) {
  const { pendingClaim } = await chrome.storage.session.get('pendingClaim');
  const offerId = msg.offerId || pendingClaim?.offerId;
  if (!offerId) return { ok: false };

  const { latestResult } = await chrome.storage.local.get('latestResult');
  const item = latestResult?.results?.find(r => r.offerId === offerId);
  const title = item?.title || pendingClaim?.title || '免费游戏';

  if (msg.status === 'claimed') {
    await rememberClaimed(offerId, title);
    await updateResultStatus(offerId, 'claimed', '');

    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Epic 免费游戏助手',
      message: `已领取：${title}`,
      priority: 2
    });
  } else {
    await updateResultStatus(
      offerId,
      'blocked',
      msg.reason || '请在打开的页面中手动完成领取'
    );
  }

  await chrome.storage.session.remove('pendingClaim');
  return { ok: true };
}

/** 用户在 popup 里手动标记「我已领取」 */
async function markClaimedByUser(offerId) {
  const { latestResult } = await chrome.storage.local.get('latestResult');
  const item = latestResult?.results?.find(r => r.offerId === offerId);

  await rememberClaimed(offerId, item?.title || '');
  await updateResultStatus(offerId, 'claimed', '已由用户手动确认');
  return { ok: true };
}

/** 记录已领取，避免下次重复提示 */
async function rememberClaimed(offerId, title) {
  const { claimedGames = [] } = await chrome.storage.local.get('claimedGames');

  if (!claimedGames.some(g => g.offerId === offerId)) {
    claimedGames.push({
      offerId,
      title,
      claimedAt: new Date().toISOString(),
      status: 'claimed'
    });
    await chrome.storage.local.set({ claimedGames });
  }
}

/** 更新最近一次检查结果里某款游戏的状态 */
async function updateResultStatus(offerId, status, note) {
  const { latestResult } = await chrome.storage.local.get('latestResult');
  const item = latestResult?.results?.find(r => r.offerId === offerId);
  if (!item) return;

  item.status = status;
  item.note = note || '';
  await chrome.storage.local.set({ latestResult });
  updateBadge(latestResult.results);
}

// ===== 核心逻辑 =====

/** 检查本周免费游戏（不再后台静默领取，领取由页面内助手完成） */
async function checkFreeGames() {
  const data = await fetchFreeGames();

  if (data === null) {
    return {
      error: '无法获取免费游戏列表，请检查网络连接',
      freeGames: [],
      upcomingGames: [],
      results: []
    };
  }

  const { games, upcoming } = data;

  if (games.length === 0 && upcoming.length === 0) {
    return { error: null, freeGames: [], upcomingGames: [], results: [] };
  }

  const { claimedGames = [] } = await chrome.storage.local.get('claimedGames');
  const claimedSet = new Set(claimedGames.map(g => g.offerId));

  const results = games.map(game => ({
    ...game,
    status: claimedSet.has(game.offerId) ? 'already_claimed' : 'available'
  }));

  const latestResult = {
    timestamp: new Date().toISOString(),
    freeGames: games,
    upcomingGames: upcoming,
    results
  };

  await chrome.storage.local.set({ latestResult });

  notifyNewFreebies(results);
  updateBadge(results);

  return { error: null, freeGames: games, upcomingGames: upcoming, results };
}

// ===== 通知 & 角标 =====

/** 只在本周新出现免费游戏时通知一次 */
async function notifyNewFreebies(results) {
  const available = results.filter(r => r.status === 'available');
  if (available.length === 0) return;

  const { notifiedOffers = [] } = await chrome.storage.local.get('notifiedOffers');
  const fresh = available.filter(g => !notifiedOffers.includes(g.offerId));
  if (fresh.length === 0) return;

  await chrome.storage.local.set({ notifiedOffers: available.map(g => g.offerId) });

  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title: 'Epic 免费游戏助手',
    message: `本周免费：${fresh.map(g => g.title).join('、')}。点击扩展图标一键领取。`,
    priority: 2
  });
}

function updateBadge(results) {
  const pending = results.filter(r => PENDING_STATUSES.includes(r.status)).length;

  if (pending > 0) {
    chrome.action.setBadgeText({ text: String(pending) });
    chrome.action.setBadgeBackgroundColor({ color: '#e74c3c' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

// ===== 生命周期事件 =====

chrome.runtime.onInstalled.addListener(async () => {
  // 只在首次安装时初始化，升级时保留已领取记录
  const { claimedGames } = await chrome.storage.local.get('claimedGames');
  if (!Array.isArray(claimedGames)) {
    await chrome.storage.local.set({ claimedGames: [] });
  }

  chrome.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_INTERVAL_MINUTES });
  checkFreeGames();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_INTERVAL_MINUTES });
  checkFreeGames();
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === CHECK_ALARM) checkFreeGames();
});

// ===== Popup / Content Script 消息通信 =====

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handlers = {
    checkNow: () => checkFreeGames(),
    getData: () => chrome.storage.local.get(['latestResult', 'claimedGames']),
    openClaim: () => openClaimTab(msg),
    claimContext: () => getClaimContext(sender, msg.url),
    claimResult: () => handleClaimResult(sender, msg),
    markClaimed: () => markClaimedByUser(msg.offerId)
  };

  const handler = handlers[msg.action];
  if (!handler) return;

  Promise.resolve(handler())
    .then(sendResponse)
    .catch(err => {
      console.error('[Epic助手] 消息处理失败:', msg.action, err);
      sendResponse({ error: err?.message || String(err) });
    });

  return true;
});
