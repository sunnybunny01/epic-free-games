/* ============================================================
   Epic 免费游戏助手 - Background Service Worker (v1.1)
   自动检测并领取 Epic Games Store 每周免费游戏
   ============================================================ */

// ===== 常量配置 =====
const FREE_GAMES_API = 'https://store-site-backend-static.ak.epicgames.com/freeGamesPromotions';
const CHECK_ALARM = 'epic-free-check';
const CHECK_INTERVAL_MINUTES = 8 * 60; // 每 8 小时检查一次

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

      const storeUrl = `https://store.epicgames.com/zh-CN/p/${productSlug}`;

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
          purchaseUrl: `https://store.epicgames.com/zh-CN/purchase?offers=1-${el.namespace}-${el.id}`,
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

// ===== 领取相关函数 =====

/** 获取 XSRF Token */
async function getXsrfToken(domain) {
  try {
    const cookie = await chrome.cookies.get({
      url: `https://${domain}`,
      name: 'XSRF-TOKEN'
    });
    return cookie?.value || null;
  } catch {
    return null;
  }
}

/**
 * 尝试通过 API 领取游戏
 * 方法1: 使用 Epic 的 Order GraphQL API
 * 方法2: 使用 Epic 的 quick-purchase REST API
 * 如果都失败，返回 needManual: true
 */
async function claimGame(namespace, offerId, title) {
  // ---- 方法1: GraphQL Order API ----
  try {
    const xsrfToken = await getXsrfToken('www.epicgames.com');
    const idempotencyKey = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

    const purchaseMutation = `
      mutation quickPurchaseCatalogOffer(
        $namespace: String!
        $offerId: String!
        $quantity: Int!
        $idempotencyKey: String!
      ) {
        Order {
          quickPurchaseCatalogOffer(
            namespace: $namespace
            offerId: $offerId
            quantity: $quantity
            idempotencyKey: $idempotencyKey
          ) {
            idempotencyKey
            orderReport {
              id
              createdTotalPrice { discountPrice }
            }
          }
        }
      }`;

    const headers = { 'Content-Type': 'application/json' };
    if (xsrfToken) headers['X-XSRF-TOKEN'] = xsrfToken;

    const resp = await fetch('https://graphql.epicgames.com/graphql', {
      method: 'POST',
      credentials: 'include',
      headers,
      body: JSON.stringify({
        query: purchaseMutation,
        variables: { namespace, offerId, quantity: 1, idempotencyKey }
      })
    });

    if (resp.ok) {
      const data = await resp.json();

      if (data.errors?.length) {
        const msg = data.errors[0]?.message || '';
        if (msg.includes('already own') || msg.includes('already entitled') || msg.includes('already purchased')) {
          return { success: true, alreadyOwned: true };
        }
        console.warn(`[Epic助手] GraphQL 方法1 错误: ${msg}`);
      } else if (data?.data?.Order?.quickPurchaseCatalogOffer) {
        return { success: true, alreadyOwned: false };
      }
    } else {
      console.warn(`[Epic助手] GraphQL API HTTP ${resp.status}`);
    }
  } catch (err) {
    console.warn(`[Epic助手] 方法1 异常:`, err.message);
  }

  // ---- 方法2: Epic Store Order REST API ----
  try {
    const xsrfToken = await getXsrfToken('store.epicgames.com')
                   || await getXsrfToken('www.epicgames.com');
    const idempotencyKey = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

    const orderResp = await fetch('https://store.epicgames.com/api/order/quick-purchase', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        ...(xsrfToken ? { 'X-XSRF-TOKEN': xsrfToken } : {})
      },
      body: JSON.stringify({
        namespace,
        offerId,
        quantity: 1,
        idempotencyKey
      })
    });

    if (orderResp.ok) {
      const data = await orderResp.json();
      if (data?.idempotencyKey || data?.orderReport) {
        return { success: true, alreadyOwned: false };
      }
      // 已拥有
      if (data?.errorCode?.includes('already')) {
        return { success: true, alreadyOwned: true };
      }
    } else if (orderResp.status === 409 || orderResp.status === 400) {
      // 409 Conflict 通常表示已拥有
      const data = await orderResp.json().catch(() => ({}));
      if (data?.errorCode?.includes('already') || data?.errorMessage?.includes('already')) {
        return { success: true, alreadyOwned: true };
      }
    }

    console.warn(`[Epic助手] 方法2 HTTP ${orderResp.status}`);
  } catch (err) {
    console.warn(`[Epic助手] 方法2 异常:`, err.message);
  }

  // ---- 所有自动方法都失败，需要手动领取 ----
  return { success: false, needManual: true, error: '自动领取接口不可用，请手动领取' };
}

// ===== 核心逻辑 =====

/** 检查并自动领取所有免费游戏 */
async function checkAndClaimAll() {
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

  // 读取已领取记录
  const { claimedGames = [] } = await chrome.storage.local.get('claimedGames');
  const claimedSet = new Set(claimedGames.map(g => g.offerId));

  const results = [];

  for (const game of games) {
    if (claimedSet.has(game.offerId)) {
      results.push({ ...game, status: 'already_claimed' });
      continue;
    }

    const result = await claimGame(game.namespace, game.offerId, game.title);

    if (result.success) {
      results.push({
        ...game,
        status: result.alreadyOwned ? 'already_owned' : 'claimed'
      });
      claimedGames.push({
        offerId: game.offerId,
        title: game.title,
        claimedAt: new Date().toISOString(),
        status: result.alreadyOwned ? 'already_owned' : 'claimed'
      });
    } else if (result.needManual) {
      results.push({ ...game, status: 'need_manual', error: result.error });
    } else {
      results.push({ ...game, status: 'failed', error: result.error });
    }

    // 请求间隔
    await new Promise(r => setTimeout(r, 1500));
  }

  await chrome.storage.local.set({ claimedGames });

  const latestResult = {
    timestamp: new Date().toISOString(),
    freeGames: games,
    upcomingGames: upcoming,
    results
  };
  await chrome.storage.local.set({ latestResult });

  notifyResults(results);
  updateBadge(results);

  return { error: null, freeGames: games, upcomingGames: upcoming, results };
}

// ===== 通知 & 角标 =====

function notifyResults(results) {
  const claimed = results.filter(r => r.status === 'claimed');
  const needManual = results.filter(r => r.status === 'need_manual');
  const failed = results.filter(r => r.status === 'failed');

  if (claimed.length > 0) {
    const titles = claimed.map(r => r.title).join('、');
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Epic 免费游戏助手',
      message: `已成功领取：${titles}`,
      priority: 2
    });
  }

  if (needManual.length > 0 || failed.length > 0) {
    const titles = [...needManual, ...failed].map(r => r.title).join('、');
    chrome.notifications.create({
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Epic 免费游戏助手',
      message: `以下游戏需要手动领取：${titles}\n请点击扩展图标查看详情`,
      priority: 2
    });
  }
}

function updateBadge(results) {
  const unclaimed = results.filter(r =>
    r.status === 'failed' || r.status === 'need_manual'
  ).length;
  const claimed = results.filter(r => r.status === 'claimed').length;

  if (unclaimed > 0) {
    chrome.action.setBadgeText({ text: String(unclaimed) });
    chrome.action.setBadgeBackgroundColor({ color: '#e74c3c' });
  } else if (claimed > 0) {
    chrome.action.setBadgeText({ text: '\u2713' });
    chrome.action.setBadgeBackgroundColor({ color: '#2ecc71' });
  } else {
    chrome.action.setBadgeText({ text: '' });
  }
}

// ===== 生命周期事件 =====

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ claimedGames: [], latestResult: null });
  chrome.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_INTERVAL_MINUTES });
  checkAndClaimAll();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_INTERVAL_MINUTES });
  checkAndClaimAll();
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === CHECK_ALARM) checkAndClaimAll();
});

// ===== Popup 消息通信 =====

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.action === 'checkNow') {
    checkAndClaimAll().then(sendResponse);
    return true;
  }
  if (msg.action === 'getData') {
    chrome.storage.local.get(['latestResult', 'claimedGames'], data => {
      sendResponse(data);
    });
    return true;
  }
});
